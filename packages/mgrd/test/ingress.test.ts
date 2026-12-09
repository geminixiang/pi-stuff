import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { codeIdentity } from "../src/code.ts";
import { createIngress } from "../src/ingress.ts";
import { openStore } from "../src/store.ts";

const store = openStore(":memory:");
store.setRules("manager", [{ level: "general", filter: { prefix: { source: "" } } }]);
const server = createIngress(store);
let url = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
});
after(() => {
  server.close();
  store.close();
});

const event = {
  specversion: "1.0",
  id: "n1",
  source: "github",
  type: "com.github.notification.mention",
  subject: "owner/repo#1",
  data: { title: "hi" },
};

const post = (body: unknown, type = "application/cloudevents+json") =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const rows = () =>
  store.db.prepare("SELECT seq, source, id, event FROM events ORDER BY seq").all() as {
    seq: number;
    source: string;
    id: string;
    event: string;
  }[];

test("stores subscription defaults separately from worker facts and rekeys a replacement", async () => {
  const at = (path: string) => new URL(path, url);
  const put = (path: string, value: unknown) =>
    fetch(at(path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
  const model = "/subscriptions/manager/worker-model";
  const first = "block:00000000-0000-4000-8000-000000000001";
  const next = "block:00000000-0000-4000-8000-000000000002";
  const facts = {
    harness: "pi",
    cwd: "/workspace",
    createdAt: 1,
    taskId: 2,
    model: "provider/old",
  };
  assert.equal(await (await fetch(at(model))).json(), null);
  assert.equal((await put(model, "bad")).status, 400);
  assert.equal((await put(model, "provider/default:medium")).status, 204);
  assert.equal(await (await fetch(at(model))).json(), "provider/default:medium");
  assert.equal((await put(`/workers/${first}`, facts)).status, 204);
  assert.equal(
    (await put(`/workers/${next}`, { ...facts, previousBlockId: first, model: "provider/new" }))
      .status,
    204,
  );
  assert.equal((await fetch(at(`/workers/${first}`))).status, 404);
  assert.deepEqual(await (await fetch(at(`/workers/${next}`))).json(), {
    ...facts,
    blockId: next,
    model: "provider/new",
  });
});

test("stores a structured event once per source and id", async () => {
  assert.equal((await post(event)).status, 201);
  assert.equal((await post({ ...event, data: { title: "edited" } })).status, 200);
  assert.equal((await post({ ...event, source: "beeper" })).status, 201);
  const stored = rows().filter((row) => row.id === "n1");
  assert.equal(stored.length, 2);
  assert.deepEqual(JSON.parse(stored[0].event), event);
  assert.ok(stored[0].seq < stored[1].seq);
});

test("sequence numbers are never reused", async () => {
  const last = rows().at(-1)!.seq;
  store.db.exec(`DELETE FROM events WHERE seq = ${last}`);
  assert.equal((await post({ ...event, id: "after-delete" })).status, 201);
  assert.equal(rows().at(-1)!.seq, last + 1);
});

test("rejects requests that are not structured CloudEvents", async () => {
  assert.equal((await post(event, "application/json")).status, 415);
  assert.equal((await post("{", "application/cloudevents+json")).status, 400);
  assert.equal((await post([event])).status, 400);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url.replace("/events", "/unknown"), { method: "POST" })).status, 404);
  assert.equal((await post("x".repeat((1 << 20) + 1))).status, 413);
});

test("a client disconnect during upload leaves ingress running", async () => {
  const socket = createConnection(Number(new URL(url).port), "127.0.0.1");
  await once(socket, "connect");
  const incoming = new Promise<IncomingMessage>((resolve) => server.once("request", resolve));
  socket.write(
    "POST /events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/cloudevents+json\r\nContent-Length: 100\r\n\r\n{",
  );
  const request = await incoming;
  const closed = new Promise<void>((resolve) => request.once("close", resolve));
  socket.destroy();
  await closed;
  assert.equal((await post({ ...event, id: "after-disconnect" })).status, 201);
});

test(
  "ingress closes the socket after a client half-closes an incomplete upload",
  { timeout: 1000 },
  async (t) => {
    const socket = createConnection(Number(new URL(url).port), "127.0.0.1");
    t.after(() => socket.destroy());
    await once(socket, "connect");
    const closed = once(socket, "close");
    socket.resume();
    socket.end(
      "POST /events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/cloudevents+json\r\nContent-Length: 100\r\n\r\n{",
    );
    await closed;
    assert.equal((await post({ ...event, id: "after-fin" })).status, 201);
  },
);

test("a 20,000-level rule returns 400 without stopping ingress", async () => {
  const depth = 20_000;
  const rulesUrl = new URL("/subscriptions/manager/rules", url);
  const original: unknown = await (await fetch(rulesUrl)).json();
  const response = await fetch(rulesUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body:
      '[{"level":"urgent","filter":' +
      '{"all":['.repeat(depth) +
      '{"exact":{"source":"test"}}' +
      "]}".repeat(depth) +
      "}]",
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /nested too deeply/);
  assert.deepEqual(await (await fetch(rulesUrl)).json(), original);
  assert.equal((await post({ ...event, id: "after-deep-rule" })).status, 201);
});

test("SQLite failures return 500 rather than validation errors", async () => {
  store.db.exec("PRAGMA query_only = ON");
  try {
    assert.equal((await post({ ...event, id: "write-failure" })).status, 500);
    const response = await fetch(new URL("/subscriptions/manager/rules", url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "[]",
    });
    assert.equal(response.status, 500);
  } finally {
    store.db.exec("PRAGMA query_only = OFF");
  }
  assert.equal((await post({ ...event, id: "write-restored" })).status, 201);
});

test("a malformed stored rule fails the request without stopping ingress", async () => {
  store.db.exec("UPDATE subscription SET rules = '{}' WHERE name = 'manager'");
  try {
    const rules = await fetch(new URL("/subscriptions/manager/rules", url));
    assert.equal(rules.status, 200);
    assert.deepEqual(await rules.json(), {});
    const response = await fetch(new URL("/subscriptions/manager/events", url));
    assert.equal(response.status, 500);
  } finally {
    store.setRules("manager", [{ level: "general", filter: { prefix: { source: "" } } }]);
  }
  assert.equal((await post({ ...event, id: "after-rule-error" })).status, 201);
  const recovered = await fetch(new URL("/subscriptions/manager/events", url));
  assert.equal(recovered.status, 200);
  await recovered.json();
});

test("the store rejects events with missing or mistyped attributes", async () => {
  const invalid = [
    { ...event, id: "s1", specversion: "0.3" },
    { ...event, id: "" },
    { ...event, id: 1 },
    { ...event, id: "s2", source: 5 },
    { ...event, id: "s3", source: undefined },
    { ...event, id: "s4", type: { a: 1 } },
    { ...event, id: "s5", subject: 1 },
    { ...event, id: "t1", time: "2099-01-01" },
    { ...event, id: "t2", time: 2470000 },
    { ...event, id: "t3", time: "2099-12-03 10:00:00" },
    { ...event, id: "t4", time: "12:00" },
    { ...event, id: "t5", time: "now" },
    { ...event, id: "t6", time: "2026-12-03T10:00:00" },
  ];
  for (const body of invalid) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  const valid = [
    { ...event, id: "v1", time: "2026-12-03T10:00:00Z" },
    { ...event, id: "v2", time: "2026-12-03t10:00:00.5z" },
    { ...event, id: "v3", time: "2026-12-03T10:00:00.123456+08:00" },
  ];
  for (const body of valid) assert.equal((await post(body)).status, 201, JSON.stringify(body));
});

test("GET / reports when this mgrd started and which code it runs, without paths", async () => {
  const response = await fetch(new URL("/", url));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    started: new Date(performance.timeOrigin).toISOString(),
    code: codeIdentity(),
  });
  assert.equal((await fetch(new URL("/", url), { method: "POST" })).status, 405);
});

test("a conditional PUT creates rules only when the subscription does not exist", async () => {
  const put = (rules: unknown) =>
    fetch(new URL("/subscriptions/racing/rules", url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-None-Match": "*" },
      body: JSON.stringify(rules),
    });
  const mine = [{ level: "low", filter: { exact: { source: "beeper" } } }];
  assert.equal((await put(mine)).status, 204);
  const response = await put([{ level: "urgent", filter: { exact: { source: "worker" } } }]);
  assert.equal(response.status, 412);
  assert.deepEqual(store.rules("racing"), mine);
});

test("the code identity changes with the content, not the modification time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mgrd-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "main.ts"), "one");
  writeFileSync(join(dir, "notes.txt"), "ignored");
  const before = codeIdentity(dir);
  utimesSync(join(dir, "main.ts"), new Date(), new Date(Date.now() + 60_000));
  writeFileSync(join(dir, "notes.txt"), "changed");
  assert.equal(codeIdentity(dir), before);
  writeFileSync(join(dir, "main.ts"), "two");
  assert.notEqual(codeIdentity(dir), before);
});
