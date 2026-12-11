import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, measure, until } from "./fixture.ts";

const probe = "/notifications?all=false&participating=true&per_page=1",
  base = "2026-01-01T12:00:00.000Z",
  mod = "Thu, 01 Jan 2026 12:00:00 GMT",
  since =
    "/notifications?all=false&participating=true&per_page=100&since=2026-01-01T11%3A59%3A59.000Z";
const ok = (body, headers = {}) => ({ status: 200, body, headers });
const note = (id, time) => ({
  id,
  updated_at: time,
  reason: "mention",
  repository: { full_name: "example/project" },
  subject: {
    type: "PullRequest",
    title: "Review",
    url: "https://api.github.com/repos/example/project/pulls/2",
    latest_comment_url: "https://api.github.com/repos/example/project/issues/comments/" + id,
  },
});
const commentPath = (id) => "/repos/example/project/issues/comments/" + id;
const reports = (f, suffix) => f.events().filter((e) => e.type.endsWith(suffix));

test("Beeper authenticates, subscribes, caches chat facts and deduplicates edits and outages", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 2; i++) await f.start("beeper-bridge").failed();
  assert.deepEqual(
    f.events().map((e) => e.id),
    ["state:failed:never"],
  );
  assert.match(f.events()[0].data.reason, /token/);
  f.token();
  f.beeper.accountStatus = "offline";
  await f.start("beeper-bridge").failed();
  assert.equal(f.events().length, 1);
  f.beeper.accountStatus = "connected";
  const p = f.start("beeper-bridge");
  await until(() => reports(f, ".connected").length);
  assert.deepEqual(f.beeper.sub, { type: "subscriptions.set", requestID: "all", chatIDs: ["*"] });
  const connected = reports(f, ".connected")[0];
  assert.equal(connected.id, "state:connected:" + connected.time);
  const send = (entries) => f.beeper.ws.send(JSON.stringify({ type: "message.upserted", entries }));
  const m = {
    id: "1",
    accountID: "acct",
    chatID: "room/1",
    senderName: "Ann",
    mentions: [{ userID: "Self" }],
    timestamp: "2099-01-01T00:00:00Z",
    text: '<blockquote>QC:<br><a href="/">Alice</a> &lt;1&gt; &amp; &#39;ok&#x27;</blockquote>',
  };
  send([
    m,
    { ...m, text: "edit" },
    { ...m, id: "old", timestamp: "2000-01-01T00:00:00Z" },
    { ...m, id: "bad", timestamp: "2099-02-29T12:00:00Z" },
    {
      ...m,
      id: "2",
      timestamp: undefined,
      mentions: ["@network_self:test"],
      isSender: true,
      text: "x".repeat(500),
    },
    { ...m, id: "3", mentions: ["other"], senderName: undefined, senderID: "id" },
  ]);
  await until(() => reports(f, ".message").length === 3);
  assert.deepEqual(reports(f, ".message")[0], {
    specversion: "1.0",
    source: "beeper",
    type: "com.beeper.message",
    id: "room/1:1",
    subject: "General",
    network: "Slack",
    chattype: "group",
    sender: "Ann",
    mentionsme: true,
    time: m.timestamp,
    data: { account: "acct", chat: "room/1", message: "1", excerpt: "QC: Alice <1> & 'ok'" },
  });
  const [, two, three] = reports(f, ".message");
  assert.equal(two.time, undefined);
  assert.equal(two.sender, "me");
  assert.equal(two.mentionsme, true);
  assert.equal(two.data.excerpt, "x".repeat(200) + "…");
  assert.equal(three.sender, "id");
  assert.equal(three.mentionsme, false);
  await measure("beeper", p.pid, async () => {
    send(Array.from({ length: 100 }, (_, i) => ({ ...m, id: "load" + i })));
    await until(() => reports(f, ".message").length === 103);
  });
  assert.deepEqual(f.beeper.lookups, ["room/1"]);
  f.beeper.ws.close(1011);
  await p.failed();
  assert.equal(reports(f, ".failed").at(-1).data.reason, "WebSocket closed (1011)");
  rmSync(join(f.home, "token"));
  await f.start("beeper-bridge").failed();
  assert.deepEqual(
    reports(f, ".failed").map((e) => e.id),
    ["state:failed:never", "state:failed:" + connected.time],
  );
});

test("Beeper looks up each chat once within an interleaved message batch", async (t) => {
  const f = await fixture(t);
  f.beeper.rooms.set("dm/2", { title: "Sam", network: "Signal", type: "single" });
  f.token();
  f.start("beeper-bridge");
  await until(() => reports(f, ".connected").length);
  f.beeper.ws.send(
    JSON.stringify({
      type: "message.upserted",
      entries: ["room/1", "dm/2", "room/1"].map((chatID, i) => ({
        chatID,
        id: String(i),
        accountID: "a",
      })),
    }),
  );
  await until(() => reports(f, ".message").length === 3);
  assert.deepEqual(
    reports(f, ".message").map((e) => [e.id, e.subject, e.network, e.chattype]),
    [
      ["room/1:0", "General", "Slack", "group"],
      ["dm/2:1", "Sam", "Signal", "single"],
      ["room/1:2", "General", "Slack", "group"],
    ],
  );
  assert.deepEqual(f.beeper.lookups, ["room/1", "dm/2"]);
});

for (const [ending, code] of [
  ["close", 1011],
  ["terminate", 1006],
])
  test("Beeper reports " + ending + " without waiting for outstanding delivery", async (t) => {
    const f = await fixture(t);
    f.token();
    f.beeper.rooms.get("room/1").type = "single";
    const p = f.start("beeper-bridge");
    await until(() => reports(f, ".connected").length);
    let release;
    const blocked = new Promise((r) => (release = r));
    f.beforeReply((e) => (e.type === "com.beeper.message" ? blocked : undefined));
    try {
      const send = (id) =>
        f.beeper.ws.send(
          JSON.stringify({
            type: "message.upserted",
            entries: [{ id, accountID: "a", chatID: "room/1", mentions: [{ id: "Self" }] }],
          }),
        );
      send("one");
      await until(() => reports(f, ".message").length);
      send("two");
      if (ending === "terminate") f.beeper.ws.terminate();
      else f.beeper.ws.close(code);
      await p.failed(1000);
      const [failed] = reports(f, ".failed");
      assert.equal(failed.id, "state:failed:" + reports(f, ".connected")[0].time);
      assert.equal(failed.data.reason, "WebSocket closed (" + code + ")");
      assert.deepEqual(
        reports(f, ".message").map((e) => [e.data.message, e.chattype, e.mentionsme]),
        [["one", "single", true]],
      );
    } finally {
      release();
    }
  });

test("GitHub uses the longer poll interval, validates conditional probes and preserves an empty cursor", async (t) => {
  const f = await fixture(t),
    headers = { Date: mod, "Last-Modified": mod };
  writeFileSync(join(f.state, "github-bridge-poll-interval"), "2s\n");
  f.routes({ [probe]: ok([], { ...headers, "X-Poll-Interval": "3" }) });
  const p = f.start("github-bridge");
  await until(() => f.checkpointValue() === base);
  const initial = statSync(f.checkpoint);
  f.routes({ [probe]: ok([], headers) });
  await until(() => f.requests().length >= 2);
  const [first, second] = f.requests();
  assert.equal(second.status, 304);
  assert.equal(second.header, "If-Modified-Since: " + mod);
  assert(second.at - first.at >= 3000);
  const newer = "Thu, 01 Jan 2026 12:03:00 GMT";
  f.routes({
    [probe]: ok([], { Date: newer, "Last-Modified": newer, "X-Poll-Interval": "1" }),
    [since]: ok([]),
  });
  await until(() => f.requests().length >= 3, 70000);
  assert(f.requests()[2].at - second.at >= 60000);
  await until(() => f.requests().length >= 5);
  const [, , third, , fifth] = f.requests();
  assert(fifth.at - third.at >= 2000);
  await p.stop();
  assert.deepEqual(
    f
      .requests()
      .slice(0, 5)
      .map(({ path, header, status }) => [path, header, status]),
    [
      [probe, undefined, 200],
      [probe, "If-Modified-Since: " + mod, 304],
      [probe, "If-Modified-Since: " + mod, 200],
      [since, undefined, 200],
      [probe, "If-Modified-Since: " + newer, 304],
    ],
  );
  assert.equal(f.checkpointValue(), base);
  assert.equal(statSync(f.checkpoint).ino, initial.ino);
  assert.deepEqual(
    f.events().map((e) => e.type),
    ["com.github.bridge.connected"],
  );
});

test("GitHub baseline, conditional polls, paginated facts, ordering and restart overlap", async (t) => {
  const f = await fixture(t),
    pr = ok([], { Date: mod, "Last-Modified": mod, "X-Poll-Interval": "1" });
  writeFileSync(join(f.state, "github-bridge-poll-interval"), "1s\n");
  f.routes({ [probe]: pr });
  const started = Date.now(),
    p = f.start("github-bridge");
  await until(() => f.checkpointValue() === base);
  await until(() => f.calls().includes("IMS " + probe));
  assert(Date.now() - started >= 950);
  assert.match(reports(f, ".connected")[0].data.note, /missing.*new baseline/);
  const page2 = "/notifications?page=2",
    recent = "2026-01-01T12:02:00Z",
    older = "2026-01-01T12:01:00Z";
  const examples = JSON.parse(readFileSync(new URL("./comments.json", import.meta.url), "utf8"));
  const items = examples.map((_, i) => note(String(i), older)),
    routes = {
      [probe]: ok([], { "Last-Modified": "changed", "X-Poll-Interval": "1" }),
      [since]: ok([note("gone", recent)], { Link: `<https://api.github.com${page2}>; rel="next"` }),
      [page2]: ok(items),
      "/user": ok({ login: "me" }),
      [commentPath("gone")]: { status: 410 },
    };
  for (const [i, { comment }] of examples.entries()) routes[commentPath(i)] = ok(comment);
  await measure("github", p.pid, async () => {
    f.routes(routes);
    await until(() => f.checkpointValue() === recent);
  });
  const rows = reports(f, ".notification");
  assert.equal(rows.length, items.length + 1);
  for (const [
    i,
    {
      want: { bot, mentionsme },
    },
  ] of examples.entries())
    assert.deepEqual(rows[i], {
      specversion: "1.0",
      id: i + ":" + older,
      time: older,
      type: "com.github.notification",
      source: "github",
      subject: "example/project",
      reason: "mention",
      bot,
      mentionsme,
      data: {
        notification: String(i),
        kind: "PullRequest",
        title: "Review",
        url: "https://github.com/example/project/pull/2",
      },
    });
  assert.equal(rows.at(-1).bot, undefined);
  assert.equal(rows.at(-1).mentionsme, undefined);
  assert.equal(f.calls().filter((c) => c === "/user").length, 1);
  await p.stop();
  const overlap = since.replace("11%3A59%3A59", "12%3A01%3A59");
  f.routes({ ...routes, [overlap]: routes[since] });
  const again = f.start("github-bridge");
  await until(() => reports(f, ".connected").length === 2);
  assert.equal(reports(f, ".notification").length, rows.length);
  assert.match(reports(f, ".connected").at(-1).data.note, /read on GitHub/);
  writeFileSync(f.checkpoint, "invalid");
  await until(() => reports(f, ".connected").length === 3);
  assert.match(reports(f, ".connected").at(-1).data.note, /invalid/);
  await until(
    () => f.checkpointValue() === base || Date.parse(f.checkpointValue()) > Date.parse(base),
  );
  rmSync(f.checkpoint);
  await until(() => reports(f, ".connected").length === 4 && f.checkpointValue() !== undefined);
  await again.stop();
  f.routes({ [probe]: { status: 502 } });
  await f.start("github-bridge").failed();
  assert.equal(reports(f, ".failed")[0].id, "state:failed:" + reports(f, ".connected").at(-1).time);
});

for (const [name, list, comment, reason] of [
  ["server error", null, { status: 502 }, /502/],
  ["invalid comment", null, ok({}), /content/],
  ["unauthorized", null, { status: 401 }, /401/],
  ["rate limited", null, { status: 429 }, /429/],
  ["truncated list", { status: 200, raw: "[{" }, null, /JSON/],
  ["missing repository", ok([{ ...note("1", base), repository: null }]), null, /notification/],
  ["invalid time", ok([note("1", "2023-02-29T00:00:00Z")]), null, /notification/],
  [
    "repeated page",
    ok([], { Link: `<https://api.github.com${since}>; rel="next"` }),
    null,
    /repeats/,
  ],
])
  test("GitHub leaves checkpoint and batch untouched on " + name, async (t) => {
    const f = await fixture(t);
    writeFileSync(f.checkpoint, base);
    const routes = {
      [probe]: ok([]),
      [since]: list ?? ok([note("1", base)]),
      [commentPath("1")]: comment ?? { status: 404 },
    };
    f.routes(routes);
    await f.start("github-bridge").failed();
    assert.equal(f.checkpointValue(), base);
    assert.deepEqual(
      f.events().map((e) => e.id),
      ["state:failed:never"],
    );
    assert.match(f.events()[0].data.reason, reason);
    routes[since] = ok([note("1", "2026-01-01T12:01:00Z")]);
    routes[commentPath("1")] = { status: 404 };
    f.routes(routes);
    const p = f.start("github-bridge");
    await until(() => reports(f, ".connected").length);
    assert.equal(f.checkpointValue(), "2026-01-01T12:01:00Z");
    await p.stop();
  });

test("GitHub retries an incomplete batch from the old cursor without duplicating the prefix", async (t) => {
  const f = await fixture(t),
    time = "2026-01-01T12:01:00Z";
  writeFileSync(f.checkpoint, base);
  const items = ["a", "b", "c"].map((id) => note(id, time));
  f.routes({
    [probe]: ok([]),
    [since]: ok(items),
    ...Object.fromEntries(items.map((item) => [commentPath(item.id), { status: 404 }])),
  });
  f.reject((e) => (e.id === "b:" + time ? 503 : 0));
  await f.start("github-bridge").failed();
  assert.equal(f.checkpointValue(), base);
  assert.deepEqual(
    reports(f, ".notification").map((e) => e.data.notification),
    ["a"],
  );
  f.reject((e) => (e.id === "c:" + time ? 400 : 0));
  const p = f.start("github-bridge");
  await until(() => reports(f, ".connected").length);
  assert.equal(f.checkpointValue(), time);
  assert.deepEqual(
    reports(f, ".notification").map((e) => e.data.notification),
    ["a", "b"],
  );
  await p.stop();
});

test(
  "replacing the bridge executable closes the stream and replays an interrupted batch",
  { timeout: 25000 },
  async (t) => {
    const f = await fixture(t);
    const installed = join(f.home, "mgrd"),
      next = installed + ".next";
    copyFileSync(process.argv[2], installed);
    copyFileSync(installed, next);
    appendFileSync(next, "update");
    const stamp = "2026-01-01T12:01:00Z";
    writeFileSync(f.checkpoint, base);
    f.routes({
      [probe]: ok([]),
      [since]: ok([note("a", stamp), note("b", stamp)]),
      [commentPath("a")]: { status: 404 },
      [commentPath("b")]: { status: 404 },
    });
    f.token();
    const beeper = f.start("beeper-bridge", installed);
    await until(() => reports(f, ".connected").some((e) => e.source === "beeper"));
    const reply = Promise.withResolvers<void>();
    f.beforeReply((e) => (e.type === "com.github.notification" ? reply.promise : undefined));
    const github = f.start("github-bridge", installed);
    try {
      await until(() => reports(f, ".notification").length === 1);
      renameSync(next, installed);
      assert.deepEqual(await Promise.all([beeper.closed, github.closed]), [0, 0]);
      assert.equal(f.checkpointValue(), base);
      assert.equal(reports(f, ".notification").length, 1);
      assert.deepEqual(reports(f, ".failed"), []);
    } finally {
      reply.resolve();
    }
    const replacement = f.start("github-bridge", installed);
    await until(() => f.checkpointValue() === stamp);
    assert.deepEqual(
      reports(f, ".notification").map((e) => e.data.notification),
      ["a", "b"],
    );
    await replacement.stop();
  },
);

test("GitHub never checkpoints an incomplete post and reports command failures once", async (t) => {
  const f = await fixture(t);
  f.routes({});
  await f.start("github-bridge").failed();
  await f.start("github-bridge").failed();
  assert.deepEqual(
    f.events().map((e) => e.id),
    ["state:failed:never"],
  );
  f.routes({
    [probe]: ok([], { Date: mod }),
    [since]: ok([note("1", "2026-01-01T12:01:00Z")]),
    [commentPath("1")]: { status: 404 },
  });
  f.reject(503);
  await f.start("github-bridge").failed();
  assert.equal(f.checkpointValue(), undefined);
  writeFileSync(f.checkpoint, base);
  await f.start("github-bridge").failed();
  assert.equal(f.checkpointValue(), base);
});
