import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createIngress, parseEvent } from "../src/ingress.ts";
import { openStore } from "../src/store.ts";

const store = openStore(":memory:");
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
  source: "https://api.github.com/notifications",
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
  store.db
    .prepare("SELECT source, id, event, received_at, ready_at FROM events ORDER BY seq")
    .all() as {
    source: string;
    id: string;
    event: string;
    received_at: number;
    ready_at: number;
  }[];

test("stores a structured event once per source and id", async () => {
  assert.equal((await post(event)).status, 201);
  assert.equal((await post({ ...event, data: { title: "edited" } })).status, 200);
  assert.equal((await post({ ...event, source: "beeper" })).status, 201);
  const stored = rows().filter((row) => row.id === "n1");
  assert.equal(stored.length, 2);
  assert.deepEqual(JSON.parse(stored[0].event), event);
});

test("an event time in the future delays it", async () => {
  const time = new Date(Date.now() + 3_600_000).toISOString();
  assert.equal((await post({ ...event, id: "later", time })).status, 201);
  const row = rows().find((row) => row.id === "later")!;
  assert.equal(row.ready_at, Date.parse(time));
  assert.ok(row.received_at < row.ready_at);
});

test("a past event time is ready on arrival", async () => {
  assert.equal((await post({ ...event, id: "old", time: "2026-01-01T00:00:00Z" })).status, 201);
  const row = rows().find((row) => row.id === "old")!;
  assert.equal(row.ready_at, row.received_at);
});

test("rejects requests that are not structured CloudEvents", async () => {
  assert.equal((await post(event, "application/json")).status, 415);
  assert.equal((await post("{", "application/cloudevents+json")).status, 400);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url.replace("/events", "/"), { method: "POST" })).status, 404);
  assert.equal((await post("x".repeat((1 << 20) + 1))).status, 413);
});

test("validates required and typed attributes", () => {
  assert.equal(parseEvent([]), "body must be a JSON object");
  assert.equal(parseEvent({ ...event, specversion: "0.3" }), "specversion must be 1.0");
  assert.equal(parseEvent({ ...event, id: "" }), "id must be a non-empty string");
  assert.equal(parseEvent({ ...event, source: undefined }), "source must be a non-empty string");
  assert.equal(parseEvent({ ...event, subject: 1 }), "subject must be a string");
  assert.equal(parseEvent({ ...event, time: "yesterday" }), "time must be an RFC 3339 timestamp");
  assert.equal(
    parseEvent({ ...event, Bad: 1 }),
    "attribute Bad must use lowercase letters and digits",
  );
  assert.deepEqual(parseEvent({ ...event, time: "2026-12-03T10:00:00.5+08:00" }), {
    ...event,
    time: "2026-12-03T10:00:00.5+08:00",
  });
});
