import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "./server.mjs";

const manager = "/subscriptions/manager";
const other = "/subscriptions/other";
const ce = { "Content-Type": "application/cloudevents+json; charset=utf-8" };
const event = (id, extra = {}) => ({
  specversion: "1.0",
  source: "beeper",
  type: "com.beeper.message",
  id,
  ...extra,
});
const fallback = { level: "general", filter: { prefix: { source: "" } } };
const urgent = {
  level: "urgent",
  filter: {
    any: [
      { exact: { source: "worker", owner: "manager" } },
      { all: [{ exact: { mentionsme: true } }, { not: { prefix: { subject: "quiet/" } } }] },
    ],
  },
};
const poll = async (s, name = manager) => (await s.get(name + "/events")).events;
const ack = (s, seq, status = 204, turn) => s.send("POST", manager + "/ack", status, { seq, turn });
const summary = (rows) => rows.map(({ event, level }) => [event.id, level]);
const snapshot = (s) => s.get("/subscriptions");

async function waitForScan(s, name) {
  const signal = AbortSignal.timeout(3000);
  while ((await snapshot(s)).find((row) => row.name === name)?.backlog !== 0)
    await delay(10, undefined, { signal });
}

test("identity is stable for this process and does not expose paths", async (t) => {
  const s = await fixture(t);
  const info = await s.get("/");
  assert.deepEqual(Object.keys(info).sort(), ["code", "started"]);
  assert.ok(Number.isFinite(Date.parse(info.started)));
  assert.equal(typeof info.code, "string");
  assert.ok(info.code && !/[/\\]/.test(info.code));
  assert.deepEqual(await s.get("/"), info);
  await s.request("POST", "/", 405);
  await s.request("GET", "/events", 405);
  await s.request("POST", "/subscriptions", 405);
  await s.get("/unknown", 404);
  await s.request("POST", "/unknown", 404);
});

test("ingress accepts one structured event and preserves the first copy across retries and restart", async (t) => {
  const s = await fixture(t);
  assert.deepEqual(await snapshot(s), []);
  await s.put(manager + "/rules", [fallback]);
  const first = event("same", {
    subject: "room",
    mentionsme: true,
    time: "2026-12-03T10:00:00.123456+08:00",
    data: { text: "hello" },
  });
  const second = {
    ...first,
    source: "github",
    type: "com.github.notification",
    reason: "mention",
    subject: "example/project",
    data: { title: "review" },
  };
  await s.send("POST", "/events", 201, first, ce);
  await s.post({ ...first, data: null }, 200);
  await s.post(second);
  const delivered = await poll(s);
  assert.deepEqual(
    delivered.map((row) => row.event),
    [first, second],
  );
  const [a, b] = delivered.map((row) => row.seq);
  assert.ok(Number.isSafeInteger(a) && a > 0 && Number.isSafeInteger(b) && b > a);
  await ack(s, a);
  const model = "openrouter/google/gemma:free";
  await s.put(manager + "/worker-model", model);
  const previous = await s.get("/");
  await delay(1000);
  const launching = Date.now();
  await s.restart();
  const listening = Date.now();
  const current = await s.get("/");
  const started = Date.parse(current.started);
  assert.ok(
    started >= Math.floor(launching / 1000) * 1000 && started <= listening,
    `started ${current.started} is outside the restart window`,
  );
  assert.notEqual(started, Date.parse(previous.started));
  assert.equal(current.code, previous.code);
  assert.equal(await s.get(manager + "/worker-model"), model);
  await s.post({ ...first, subject: "changed" }, 200);
  assert.deepEqual(await poll(s), [delivered[1]]);
  await ack(s, b);
  assert.deepEqual(await snapshot(s), [
    { name: "manager", cursor: b, backlog: 0, instructions: false },
  ]);
});

test("invalid envelopes are client errors, not insertions", async (t) => {
  const s = await fixture(t);
  await s.put(manager + "/rules", [fallback]);
  await s.send("POST", "/events", 415, event("x"));
  await s.request("POST", "/events", 400, "{", ce);
  await s.request("POST", "/events", 413, "x".repeat((1 << 20) + 1), ce);
  for (const value of [
    null,
    [],
    [event("x")],
    ...[
      { specversion: undefined },
      { specversion: 1 },
      { specversion: "0.3" },
      { id: undefined },
      { type: undefined },
      { type: "" },
      { source: "" },
      { id: "" },
      { id: 1 },
      { source: undefined },
      { source: 5 },
      { type: {} },
      { subject: 1 },
      { datacontenttype: false },
      { dataschema: null },
      { time: 2470000 },
      { time: "now" },
      { time: "1900-02-29T10:00:00Z" },
      { time: "2024-04-31T10:00:00Z" },
      { time: "2024-12-01T24:00:00Z" },
      { time: "2024-12-01T12:00:00+24:00" },
      { time: "2025-12-31T23:59:60Z" },
      { time: "2016-12-31T23:58:60Z" },
      { time: "2024-12-01T12:00:00.Z" },
      { time: "2024-12-01T12:00:00.123456789012345Z" },
      { time: "2099-01-01" },
      { time: "12:00" },
      { time: "2026-12-03 10:00:00" },
      { time: "2026-12-03T10:00:00" },
    ].map((extra) => event("x", extra)),
  ])
    await s.post(value, 400);
  assert.equal((await snapshot(s))[0].backlog, 0);
  for (const time of [
    "2026-12-03T10:00:00Z",
    "2026-12-03t10:00:00.5z",
    "2000-02-29T03:00:00+03:00",
    "2024-12-01T12:00:00.12345678901234Z",
    "2017-01-01T00:59:60+01:00",
  ])
    await s.post(event(time, { time }));
});

test("the ingress body limit counts encoded UTF-8 bytes", async (t) => {
  const s = await fixture(t);
  const full = event("byte-limit", { data: "" });
  const remaining = (1 << 20) - Buffer.byteLength(JSON.stringify(full));
  full.data = "界".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
  await s.post(full);
  await s.post({ ...full, data: full.data + "x" }, 413);
});

test("a truncated HTTP upload closes without losing the listener", async (t) => {
  const s = await fixture(t);
  for (const fin of [true, false]) {
    const socket = createConnection(Number(s.url.port), s.url.hostname);
    t.after(() => socket.destroy());
    await once(socket, "connect");
    const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
    socket.resume();
    await new Promise((resolve) =>
      socket.write(
        "POST /events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/cloudevents+json\r\nContent-Length: 100\r\n\r\n{",
        resolve,
      ),
    );
    if (fin) socket.end();
    else socket.destroy();
    await closed;
    await s.post(event("after-" + fin));
  }
});

test("only rule creation makes a subscription; configuration survives rejected updates", async (t) => {
  const s = await fixture(t);
  for (const part of ["rules", "events", "instructions", "worker-model"])
    await s.get(manager + "/" + part, 404);
  await ack(s, 0, 404);
  await s.put(manager + "/instructions", { urgent: "Page me." }, 404);
  await s.put(manager + "/worker-model", "opaque", 404);
  await s.put("/subscriptions/Bad/rules", [], 400);
  const createOnly = { "If-None-Match": "*" };
  await s.put(manager + "/rules", [urgent], 204, createOnly);
  await s.put(manager + "/rules", [], 412, createOnly);
  for (const filter of [
    { suffix: { a: "x" } },
    { any: [] },
    { not: [] },
    { exact: {} },
    { exact: { Bad: 1 } },
    { prefix: { a: 1 } },
    { not: { prefix: { subject: 1 } } },
    { exact: { a: 1 }, prefix: { b: "x" } },
  ])
    await s.put(manager + "/rules", [{ level: "low", filter }], 400);
  await s.put(manager + "/rules", {}, 400);
  await s.put(manager + "/rules", [{ ...urgent, level: "loud" }], 400);
  await s.request(
    "PUT",
    manager + "/rules",
    400,
    '[{"level":"urgent","filter":' +
      '{"all":['.repeat(20000) +
      '{"exact":{"source":"test"}}' +
      "]}".repeat(20000) +
      "}]",
  );
  await s.post(event("after-deep-rule"));
  assert.deepEqual(await s.get(manager + "/rules"), [urgent]);
  assert.deepEqual(await s.get(manager + "/instructions"), {});
  assert.equal(await s.get(manager + "/worker-model"), null);
  const instructions = { urgent: "Page me.", low: "Track only." };
  await s.put(manager + "/instructions", instructions);
  for (const value of [[], "text", { loud: "x" }, { urgent: 1 }, { low: " " }])
    await s.put(manager + "/instructions", value, 400);
  for (const model of [
    "opaque",
    "openrouter/~openai/gpt-sol-latest",
    "openrouter/google/gemma:free",
    "openrouter/openai/gpt:batch:medium",
    "provider/model:medium",
  ]) {
    await s.put(manager + "/worker-model", model);
    assert.equal(await s.get(manager + "/worker-model"), model);
  }
  const byteLimit = "界".repeat(170) + "ab";
  await s.put(manager + "/worker-model", byteLimit);
  assert.equal(await s.get(manager + "/worker-model"), byteLimit);
  for (const model of ["", " ", "a\nb", "x".repeat(513), byteLimit + "x", null])
    await s.put(manager + "/worker-model", model, 400);
  await s.put(manager + "/rules", []);
  assert.equal(await s.get(manager + "/worker-model"), byteLimit);
  assert.deepEqual(await s.get(manager + "/instructions"), instructions);
  assert.equal((await snapshot(s))[0].instructions, true);
  await s.put(manager + "/instructions", {});
  assert.deepEqual(await s.get(manager + "/instructions"), {});
  assert.equal((await snapshot(s))[0].instructions, false);
});

test("exact matches JSON scalars only", async (t) => {
  const s = await fixture(t);
  const rules = [
    { level: "urgent", filter: { exact: { text: "1", number: 1, flag: false, empty: null } } },
  ];
  await s.put(manager + "/rules", rules);
  for (const nested of [{}, []])
    await s.put(
      manager + "/rules",
      [{ level: "low", filter: { not: { exact: { field: nested } } } }],
      400,
    );
  assert.deepEqual(await s.get(manager + "/rules"), rules);
  await s.post(event("missing", { text: "1", number: 1, flag: false }));
  await s.post(event("match", { text: "1", number: 1, flag: false, empty: null }));
  assert.deepEqual(summary(await poll(s)), [["match", "urgent"]]);
});

test("rules and events allow 64 JSON containers, including the root", async (t) => {
  const s = await fixture(t);
  const rules = (count) => {
    let filter = { exact: { source: "beeper" } };
    for (let i = 4; i < count; i++) filter = { not: filter };
    return [{ level: "general", filter }];
  };
  const data = (count) => {
    let node = null;
    for (let i = 1; i < count; i++) node = [node];
    return node;
  };
  await s.put(manager + "/rules", rules(64));
  await s.put(manager + "/rules", rules(65), 400);
  await s.post(event("too-deep", { data: data(65) }), 400);
  await s.post(event("at-limit", { data: data(64) }));
  assert.deepEqual(summary(await poll(s)), [["at-limit", "general"]]);
});

test("fan-out, first match, independent cursors and cumulative acknowledgements", async (t) => {
  const s = await fixture(t);
  await s.post(event("before"));
  await s.put(manager + "/rules", [urgent, { ...fallback, level: "low" }]);
  await s.put(other + "/rules", [fallback]);
  for (const [id, extra] of [
    ["mention", { mentionsme: true }],
    ["quiet", { mentionsme: true, subject: "quiet/chat" }],
    ["typed", { mentionsme: "true" }],
  ])
    await s.post(event(id, extra));
  const theirs = await poll(s, other);
  const unread = await snapshot(s);
  await ack(s, theirs.at(-1).seq, 400);
  assert.deepEqual(await snapshot(s), unread);
  const mine = await poll(s);
  assert.deepEqual(summary(mine), [
    ["mention", "urgent"],
    ["quiet", "low"],
    ["typed", "low"],
  ]);
  assert.deepEqual(
    theirs,
    mine.map((row) => ({ ...row, level: "general" })),
  );
  const [a, b, c] = mine.map((row) => row.seq);
  const before = await snapshot(s);
  for (const bad of ["x", -1, 1.5, c + 100]) await ack(s, bad, 400);
  for (const turn of [
    { mode: "nap", events: 1 },
    { mode: "turn", events: 0 },
  ])
    await ack(s, a, 400, turn);
  assert.deepEqual(await snapshot(s), before);
  await ack(s, b, 204, { mode: "turn", events: 1 });
  await s.post(event("append"));
  const afterAppend = await snapshot(s);
  await ack(s, b, 400, { mode: "turn", events: 1 });
  await ack(s, a, 400);
  const appended = (await poll(s, other)).at(-1);
  await ack(s, appended.seq, 400);
  assert.deepEqual(await snapshot(s), afterAppend);
  assert.deepEqual(summary(await poll(s)), [
    ["typed", "low"],
    ["append", "low"],
  ]);
  assert.deepEqual(summary(await poll(s, other)), [...summary(theirs), ["append", "general"]]);
  await ack(s, c, 204, { mode: "steer", events: 1 });
});

test("the unacknowledged delivery range survives a restart without another pull", async (t) => {
  const s = await fixture(t);
  await s.put(manager + "/rules", [fallback]);
  await s.put(other + "/rules", [fallback]);
  await s.post(event("delivered"));
  const [{ seq }] = await poll(s);
  await s.restart();
  await s.send("POST", other + "/ack", 400, { seq });
  await ack(s, seq);
  await ack(s, seq, 400);
});

test("a scan consumes only the unmatched prefix; an unclassified tail uses the new rules", async (t) => {
  const s = await fixture(t);
  await s.put(manager + "/rules", [urgent]);
  await s.post(event("prefix"));
  await s.post(event("match", { mentionsme: true }));
  await s.post(event("tail"));
  const matching = await poll(s);
  assert.deepEqual(summary(matching), [["match", "urgent"]]);
  const list = await snapshot(s);
  assert.equal(list[0].backlog, 2);
  assert.ok(list[0].cursor > 0 && list[0].cursor < matching[0].seq);
  await s.put(manager + "/rules", [fallback]);
  const both = await poll(s);
  assert.deepEqual(both[0], matching[0]);
  assert.deepEqual(summary(both), [
    ["match", "urgent"],
    ["tail", "general"],
  ]);
  assert.deepEqual(await snapshot(s), list);
});

test("an all-unmatched scan stays pending and a rule edit never replays its prefix", async (t) => {
  const s = await fixture(t);
  await s.put(manager + "/rules", []);
  await s.post(event("skip"));
  const pending = poll(s);
  await waitForScan(s, "manager");
  await s.put(manager + "/rules", [fallback]);
  await s.post(event("wake"));
  assert.deepEqual(summary(await pending), [["wake", "general"]]);
});

test("rename transfers the cursor, saved levels, settings and only the exact self-owner", async (t) => {
  const s = await fixture(t);
  const rules = [urgent, { level: "low", filter: { prefix: { owner: "manager" } } }];
  await s.put(manager + "/rules", rules);
  await s.put(other + "/rules", rules);
  await s.put(manager + "/instructions", { low: "Log it." });
  await s.put(manager + "/worker-model", "opaque");
  for (const id of ["a", "b"]) await s.post(event(id, { source: "worker", owner: "manager" }));
  const [a, b] = await poll(s);
  await ack(s, a.seq);
  const rename = (from, name, status) => s.send("POST", from + "/rename", status, { name });
  await rename(manager, "other", 409);
  await rename(manager, "Bad/Name", 400);
  await rename(other + "-missing", "new", 404);
  await rename(manager, "renamed", 204);
  const dest = "/subscriptions/renamed";
  assert.deepEqual(await poll(s, dest), [b]);
  assert.deepEqual(await s.get(dest + "/instructions"), { low: "Log it." });
  assert.equal(await s.get(dest + "/worker-model"), "opaque");
  assert.deepEqual(await s.get(other + "/rules"), rules);
  await s.get(manager + "/rules", 404);
  await s.post(event("new", { source: "worker", owner: "renamed" }));
  await s.post(event("old", { source: "worker", owner: "manager" }));
  assert.deepEqual(summary(await poll(s, dest)), [
    ["b", "urgent"],
    ["new", "urgent"],
    ["old", "low"],
  ]);
  await s.request("DELETE", dest, 204);
  await s.request("DELETE", dest, 404);
  assert.deepEqual(summary(await poll(s, other)), [
    ["a", "urgent"],
    ["b", "urgent"],
    ["old", "urgent"],
  ]);
  await s.put(dest + "/rules", []);
  assert.equal(await s.get(dest + "/worker-model"), null);
  assert.deepEqual(await s.get(dest + "/instructions"), {});
});

for (const action of ["rename", "delete"])
  test(action + " ends an existing long poll on the old name", async (t) => {
    const s = await fixture(t);
    await s.put(manager + "/rules", []);
    await s.post(event("skip"));
    const waiting = s.get(manager + "/events", 404);
    await waitForScan(s, "manager");
    if (action === "rename") await s.send("POST", manager + "/rename", 204, { name: "new" });
    else await s.request("DELETE", manager, 204);
    await waiting;
  });
