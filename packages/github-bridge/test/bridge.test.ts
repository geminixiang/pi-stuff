import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createIngress } from "../../mgrd/src/ingress.ts";
import { openStore } from "../../mgrd/src/store.ts";
import {
  commentFacts,
  createBridge,
  notificationEvent,
  reportFailure,
  run,
} from "../src/bridge.ts";

type Route = { status: number; headers?: Record<string, string>; body?: unknown; raw?: string };

const probe = "/notifications?all=false&participating=true&per_page=1";
const lastModified = "Thu, 01 Jan 2026 12:00:00 GMT";
const fakeGh = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const dir = __dirname;
const args = process.argv.slice(2);
const path = args.at(-1);
const modified = args.includes("-H") ? args[args.indexOf("-H") + 1].slice("If-Modified-Since: ".length) : "";
appendFileSync(dir + "/calls", (modified ? "IMS " : "") + path + "\\n");
const routes = JSON.parse(readFileSync(dir + "/routes.json", "utf8"));
const route = routes[path];
if (!route) { process.stderr.write("gh: authentication required\\n"); process.exit(1); }
const headers = route.headers ?? {};
const status = modified && headers["Last-Modified"] === modified ? 304 : route.status;
process.stdout.write("HTTP/2.0 " + status + "\\r\\n" + Object.entries(headers).map(([k, v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n" + (status === 200 ? (route.raw ?? JSON.stringify(route.body)) : ""));
process.exit(status < 300 ? 0 : 1);
`;

function notification(id: string, updated_at: string, reason = "mention") {
  return {
    id,
    reason,
    updated_at,
    repository: { full_name: "example/project" },
    subject: {
      type: "PullRequest",
      title: `Title ${id}`,
      url: "https://api.github.com/repos/example/project/pulls/2",
      latest_comment_url: `https://api.github.com/repos/example/project/issues/comments/${id}`,
    },
  };
}

async function setup(t: TestContext, routes: Record<string, Route>) {
  const dir = mkdtempSync(join(tmpdir(), "github-bridge-"));
  writeFileSync(join(dir, "gh"), fakeGh, { mode: 0o700 });
  writeFileSync(join(dir, "routes.json"), JSON.stringify(routes));
  writeFileSync(join(dir, "calls"), "");
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
  const store = openStore(":memory:");
  const server = createIngress(store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    process.env.PATH = savedPath;
    server.close();
    store.close();
    rmSync(dir, { recursive: true });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("ingress has no TCP address");
  const paths = {
    ingress: `http://127.0.0.1:${address.port}/events`,
    checkpoint: join(dir, "state", "checkpoint"),
    connected: join(dir, "state", "connected"),
  };
  return {
    paths,
    routes: (next: Record<string, Route>) =>
      writeFileSync(join(dir, "routes.json"), JSON.stringify(next)),
    calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n"),
    events: () =>
      store.db
        .prepare("SELECT event FROM events ORDER BY seq")
        .all()
        .map(({ event }): Record<string, unknown> => JSON.parse(String(event))),
  };
}

test("comment facts are independent: bot is GitHub's author type, mentionsme is a direct mention", () => {
  const comment = (login: string, body: string, type = "User") => ({ user: { login, type }, body });
  const facts = (bot: boolean, mentionsme: boolean) => ({ bot, mentionsme });
  assert.deepEqual(commentFacts(comment("ann", "hi @me"), "me"), facts(false, true));
  assert.deepEqual(commentFacts(comment("ann", "hi @meow"), "me"), facts(false, false));
  assert.deepEqual(commentFacts(comment("ann", "> @me said\n`@me`"), "me"), facts(false, false));
  assert.deepEqual(commentFacts(comment("me", "@me note"), "me"), facts(false, false));
  assert.deepEqual(commentFacts(comment("ci[bot]", "@me failed"), "me"), facts(true, true));
  assert.deepEqual(commentFacts(comment("app", "@me", "Bot"), "me"), facts(true, true));
  assert.deepEqual(commentFacts(comment("app", "build passed", "Bot"), "me"), facts(true, false));
  assert.deepEqual(
    commentFacts(comment("ann", "@me, this file was generated with the wrong version."), "me"),
    facts(false, true),
  );
  assert.deepEqual(
    commentFacts(comment("ann", "Generated with an agent"), "me"),
    facts(false, false),
  );
  assert.deepEqual(commentFacts({ body: "@me" }, "me"), {});
});

test("a mention counts only outside GitHub quotes and code", () => {
  const mentions = (body: string) =>
    commentFacts({ user: { login: "ann" }, body }, "me").mentionsme;
  for (const body of [
    "> @me",
    "   > @me",
    "```\n@me\n```",
    "~~~\n@me\n~~~",
    "  ~~~~ js\n@me\n  ~~~~",
    "text\n\n    @me code",
    "\t@me code",
    "inline `@me` and ``x ` @me``",
    "```\nunclosed fence\n@me",
  ])
    assert.equal(mentions(body), false, body);
  for (const body of [
    "> quoted\n\n@me after the quote",
    "```\ncode\n```\n@me after the fence",
    "~~~\ncode\n~~~\n@me after the tilde fence",
    "text\n\n    code\n\n@me after the indented code",
    "a paragraph\n    @me continues the paragraph",
    "    > not a quote, but code\n\n@me",
    "```js inline``` @me",
  ])
    assert.equal(mentions(body), true, body);
  assert.equal(commentFacts({ user: { login: "ann" }, body: null }, "me").mentionsme, false);
});

test("notification events carry the repository as subject and a reference as data", () => {
  assert.deepEqual(notificationEvent(notification("7", "2026-01-01T12:00:00Z"), { bot: false }), {
    specversion: "1.0",
    id: "7:2026-01-01T12:00:00Z",
    source: "github",
    type: "com.github.notification",
    time: "2026-01-01T12:00:00Z",
    subject: "example/project",
    reason: "mention",
    bot: false,
    data: {
      notification: "7",
      kind: "PullRequest",
      title: "Title 7",
      url: "https://github.com/example/project/pull/2",
    },
  });
  assert.equal(notificationEvent({ id: "7", reason: "mention" }, {}), undefined);
  assert.equal(notificationEvent(notification("7", "yesterday"), {}), undefined);
  assert.equal(notificationEvent(notification("7", "2023-02-29T01:02:03Z"), {}), undefined);
});

test("the first poll records a baseline, later polls forward new notifications once", async (t) => {
  const since =
    "/notifications?all=false&participating=true&per_page=100&since=2026-01-01T11%3A59%3A59.000Z";
  const page2 = "/notifications?all=false&participating=true&per_page=100&page=2";
  const env = await setup(t, {
    [probe]: {
      status: 200,
      headers: {
        Date: "Thu, 01 Jan 2026 12:00:00 GMT",
        "Last-Modified": lastModified,
        "X-Poll-Interval": "90",
      },
      body: [],
    },
  });
  const poll = createBridge(env.paths);
  assert.equal(await poll(), 90);
  assert.deepEqual(
    env.events().map(({ type }) => type),
    ["com.github.bridge.connected"],
  );
  assert.match(String(record(env.events()[0].data).note), /new baseline/);
  assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:00:00.000Z");
  assert.equal(await poll(), 90);
  assert.equal(env.calls().at(-1), `IMS ${probe}`);

  const comment = (login: string, body: string) => ({
    status: 200,
    body: { user: { login, type: "User" }, body },
  });
  const routes: Record<string, Route> = {
    [probe]: {
      status: 200,
      headers: {
        Date: "Thu, 01 Jan 2026 12:05:00 GMT",
        "Last-Modified": "Thu, 01 Jan 2026 12:04:00 GMT",
      },
      body: [],
    },
    [since]: {
      status: 200,
      headers: { Link: `<https://api.github.com${page2}>; rel="next"` },
      body: [notification("2", "2026-01-01T12:03:00Z"), notification("1", "2026-01-01T12:01:00Z")],
    },
    [page2]: { status: 200, body: [notification("3", "2026-01-01T12:02:00Z", "review_requested")] },
    "/user": { status: 200, body: { login: "me" } },
    "/repos/example/project/issues/comments/1": comment("ann", "@me look"),
    "/repos/example/project/issues/comments/2": comment("ci[bot]", "@me"),
    "/repos/example/project/issues/comments/3": { status: 404 },
  };
  env.routes(routes);
  assert.equal(await poll(), 60);
  const forwarded = env.events().slice(1);
  assert.deepEqual(
    forwarded.map(({ id, mentionsme, bot }) => [id, mentionsme, bot]),
    [
      ["1:2026-01-01T12:01:00Z", true, false],
      ["3:2026-01-01T12:02:00Z", undefined, undefined],
      ["2:2026-01-01T12:03:00Z", true, true],
    ],
  );
  assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:03:00Z");

  routes[probe] = {
    status: 200,
    headers: {
      Date: "Thu, 01 Jan 2026 12:06:00 GMT",
      "Last-Modified": "Thu, 01 Jan 2026 12:05:30 GMT",
    },
    body: [],
  };
  routes[
    "/notifications?all=false&participating=true&per_page=100&since=2026-01-01T12%3A02%3A59.000Z"
  ] = routes[since];
  env.routes(routes);
  const restarted = createBridge(env.paths);
  await restarted();
  assert.equal(env.events().filter(({ type }) => type === "com.github.notification").length, 3);
  assert.match(String(record(env.events().at(-1)?.data).note), /read on GitHub/);
  routes[probe] = {
    ...routes[probe],
    headers: { "Last-Modified": "Thu, 01 Jan 2026 12:07:00 GMT" },
  };
  routes[
    "/notifications?all=false&participating=true&per_page=100&since=2026-01-01T12%3A02%3A59.000Z"
  ] = { status: 200, body: [] };
  env.routes(routes);
  await restarted();
  assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:03:00Z");
});

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? { ...value } : {};

const sinceNoon =
  "/notifications?all=false&participating=true&per_page=100&since=2026-01-01T11%3A59%3A59.000Z";

for (const [name, list, comment, error] of [
  [
    "a comment 5xx",
    { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
    { status: 502 },
    /status 502\) \(\/repos\/example\/project\/issues\/comments\/1\)/,
  ],
  [
    "a comment answer that is not a comment",
    { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
    { status: 200, body: { message: "invalid" } },
    /Unexpected GitHub content \(\/repos\/example\/project\/issues\/comments\/1\)/,
  ],
  [
    "a comment 401",
    { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
    { status: 401 },
    /status 401/,
  ],
  [
    "a rate-limited comment",
    { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
    { status: 429, headers: { "Retry-After": "120" } },
    /status 429/,
  ],
  [
    "a truncated notification list",
    { status: 200, raw: '[{"id": "1"' },
    { status: 404 },
    /Invalid JSON/,
  ],
  [
    "a malformed notification",
    { status: 200, body: [{ ...notification("1", "2026-01-01T12:01:00Z"), repository: null }] },
    { status: 404 },
    /Unexpected GitHub notification/,
  ],
  [
    "a page that links to itself",
    {
      status: 200,
      headers: { Link: `<https://api.github.com${sinceNoon}>; rel="next"` },
      body: [],
    },
    { status: 404 },
    /repeats a page/,
  ],
] satisfies [string, Route, Route, RegExp][])
  test(`${name} fails before anything is forwarded or the checkpoint moves`, async (t) => {
    const env = await setup(t, {
      [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:30:00 GMT" }, body: [] },
      [sinceNoon]: list,
      "/user": { status: 200, body: { login: "me" } },
      "/repos/example/project/issues/comments/1": comment,
    });
    await writeCheckpoint(env.paths, "2026-01-01T12:00:00Z");
    await assert.rejects(createBridge(env.paths)(), error);
    assert.deepEqual(env.events(), []);
    assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:00:00Z");
    env.routes({
      [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:31:00 GMT" }, body: [] },
      [sinceNoon]: { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
      "/user": { status: 200, body: { login: "me" } },
      "/repos/example/project/issues/comments/1": {
        status: 200,
        body: { user: { login: "ann", type: "User" }, body: "@me" },
      },
    });
    await createBridge(env.paths)();
    const [first] = env.events().filter(({ type }) => type === "com.github.notification");
    assert.deepEqual([first?.bot, first?.mentionsme], [false, true]);
  });

async function writeCheckpoint(paths: { checkpoint: string }, time: string) {
  mkdirSync(dirname(paths.checkpoint), { recursive: true });
  writeFileSync(paths.checkpoint, time);
}

const notes = (events: Record<string, unknown>[]) =>
  events
    .filter(({ type }) => type === "com.github.bridge.connected")
    .map(({ data }) => String(record(data).note));

test("a checkpoint that breaks while running is announced again before the new baseline", async (t) => {
  const env = await setup(t, {
    [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:30:00 GMT" }, body: [] },
  });
  const poll = createBridge(env.paths);
  await poll();
  await writeCheckpoint(env.paths, "not a time");
  await poll();
  rmSync(env.paths.checkpoint);
  await poll();
  const seen = notes(env.events());
  assert.equal(seen.length, 3);
  assert.match(seen[0], /checkpoint was missing/);
  assert.match(seen[1], /checkpoint was invalid/);
  assert.match(seen[2], /checkpoint was missing/);
  assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:30:00.000Z");
  assert.deepEqual(readdirSync(dirname(env.paths.checkpoint)).sort(), ["checkpoint", "connected"]);
});

test("a baseline is written only after mgrd accepted the connected event", async (t) => {
  const env = await setup(t, {
    [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:30:00 GMT" }, body: [] },
  });
  const unreachable = { ...env.paths, ingress: "http://127.0.0.1:1/events" };
  await assert.rejects(createBridge(unreachable)(), /fetch failed/);
  assert.equal(existsSync(env.paths.checkpoint), false);
  await createBridge(env.paths)();
  const seen = notes(env.events());
  assert.equal(seen.length, 1);
  assert.match(seen[0], /checkpoint was missing/);
  assert.equal(existsSync(env.paths.checkpoint), true);
});

test("an unreachable mgrd fails the poll and leaves the checkpoint", async (t) => {
  const env = await setup(t, {
    [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:30:00 GMT" }, body: [] },
    [sinceNoon]: { status: 200, body: [notification("1", "2026-01-01T12:01:00Z")] },
    "/user": { status: 200, body: { login: "me" } },
    "/repos/example/project/issues/comments/1": { status: 404 },
  });
  await writeCheckpoint(env.paths, "2026-01-01T12:00:00Z");
  const paths = { ...env.paths, ingress: "http://127.0.0.1:1/events" };
  await assert.rejects(createBridge(paths)(), /fetch failed/);
  assert.equal(readFileSync(env.paths.checkpoint, "utf8"), "2026-01-01T12:00:00Z");
});

test("a failure ends the run and is reported once per connection", async (t) => {
  const env = await setup(t, {});
  await assert.rejects(run(env.paths), /network, timeout or authentication/);
  await reportFailure(env.paths, "first");
  await reportFailure(env.paths, "again");
  env.routes({
    [probe]: { status: 200, headers: { Date: "Thu, 01 Jan 2026 12:00:00 GMT" }, body: [] },
  });
  await createBridge(env.paths)();
  env.routes({ [probe]: { status: 502 } });
  await assert.rejects(run(env.paths), /status 502/);
  await reportFailure(env.paths, "later");
  const ids = env.events().map(({ id }) => String(id));
  assert.equal(ids.length, 3);
  assert.equal(ids[0], "state:failed:never");
  assert.match(ids[1], /^state:connected:/);
  assert.equal(ids[2], `state:failed:${ids[1].slice("state:connected:".length)}`);
});
