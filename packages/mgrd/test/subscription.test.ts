import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createIngress } from "../src/ingress.ts";
import { openStore } from "../src/store.ts";
import { classify, parseRules } from "../src/subscription.ts";

const store = openStore(":memory:");
const server = createIngress(store);
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  store.close();
});

const message = (id: string, extra: Record<string, unknown> = {}) => ({
  specversion: "1.0",
  id,
  source: "beeper",
  type: "com.beeper.message",
  subject: "#general",
  chattype: "group",
  mentionsme: false,
  ...extra,
});

const post = (event: unknown) =>
  fetch(`${base}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/cloudevents+json" },
    body: JSON.stringify(event),
  });
const json = (method: string, path: string, body: unknown) =>
  fetch(`${base}/subscriptions/manager${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const pull = async () =>
  (
    (await (await fetch(`${base}/subscriptions/manager/events`)).json()) as {
      events: { seq: number; level: string; event: { id: string } }[];
    }
  ).events;

const rules = [
  {
    level: "urgent",
    filter: {
      any: [
        { exact: { chattype: "single" } },
        { exact: { mentionsme: true } },
        { prefix: { sender: "Monitoring" } },
      ],
    },
  },
  {
    level: "low",
    filter: { all: [{ exact: { source: "beeper" } }, { prefix: { type: "com.beeper.message" } }] },
  },
];

test("filters classify into three levels by the first matching rule, defaulting to general", () => {
  const parsed = parseRules(rules);
  assert.equal(classify(parsed, message("a", { chattype: "single" })), "urgent");
  assert.equal(classify(parsed, message("b", { mentionsme: true })), "urgent");
  assert.equal(classify(parsed, message("c", { sender: "Monitoring alert" })), "urgent");
  assert.equal(classify(parsed, message("d")), "low");
  assert.equal(classify(parsed, message("e", { type: "com.beeper.bridge.state" })), "general");
  assert.equal(classify([], message("f")), "general");
});

test("rules are validated before they are stored", async () => {
  for (const bad of [
    {},
    [{ level: "loud", filter: { exact: { a: 1 } } }],
    [{ level: "low", filter: { exact: { a: 1 }, prefix: { b: "x" } } }],
    [{ level: "low", filter: { suffix: { a: "x" } } }],
    [{ level: "low", filter: { prefix: { a: 1 } } }],
    [{ level: "low", filter: { exact: { Bad: 1 } } }],
    [{ level: "low", filter: { any: [] } }],
  ])
    assert.equal((await json("PUT", "/rules", bad)).status, 400, JSON.stringify(bad));
  assert.equal((await json("PUT", "/rules", rules)).status, 204);
  assert.deepEqual(await (await fetch(`${base}/subscriptions/manager/rules`)).json(), rules);
});

test("a long poll waits for new events, labels them, and the cursor moves on ack", async () => {
  const waiting = pull();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await post(message("m1"));
  await post(message("m2", { chattype: "single" }));
  const first = await waiting;
  assert.deepEqual(
    first.map(({ event, level }) => [event.id, level]),
    [["m1", "low"]],
  );
  const both = await pull();
  assert.deepEqual(
    both.map(({ event, level }) => [event.id, level]),
    [
      ["m1", "low"],
      ["m2", "urgent"],
    ],
  );
  assert.equal((await json("POST", "/ack", { seq: both.at(-1)!.seq })).status, 204);
  await post(message("m2"));
  await post(message("m3"));
  assert.deepEqual(
    (await pull()).map(({ event }) => event.id),
    ["m3"],
  );
});

test("an ack past the newest event covers only stored events and needs an integer", async () => {
  assert.equal((await json("POST", "/ack", { seq: "x" })).status, 400);
  assert.equal((await json("POST", "/ack", { seq: 1e9 })).status, 204);
  await post(message("m4"));
  assert.deepEqual(
    (await pull()).map(({ event }) => event.id),
    ["m4"],
  );
});

test("a new subscription starts after the events already stored", () => {
  const fresh = openStore(":memory:");
  fresh.add(JSON.stringify(message("old")));
  fresh.db.exec("DELETE FROM subscription");
  fresh.db.exec(
    "INSERT INTO subscription VALUES ('manager', '[]', coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0))",
  );
  fresh.add(JSON.stringify(message("new")));
  assert.deepEqual(
    fresh.pending().map(({ event }) => event.id),
    ["new"],
  );
  fresh.close();
});

test("levels are kept as first classified and opened turns are counted per day", () => {
  const fresh = openStore(":memory:");
  fresh.setRules([{ level: "low", filter: { exact: { source: "beeper" } } }]);
  const day = Date.parse("2026-12-03T12:00:00");
  fresh.add(JSON.stringify(message("a")));
  fresh.add(JSON.stringify(message("b", { chattype: "single" })));
  assert.deepEqual(
    fresh.pending(day).map(({ level }) => level),
    ["low", "low"],
  );
  fresh.setRules([{ level: "urgent", filter: { exact: { chattype: "single" } } }]);
  assert.deepEqual(
    fresh.pending(day + 1).map(({ level }) => level),
    ["low", "low"],
  );
  fresh.add(JSON.stringify(message("c", { chattype: "single" })));
  assert.deepEqual(
    fresh.pending(day + 2).map(({ level }) => level),
    ["low", "low", "urgent"],
  );
  fresh.ack(3, { mode: "turn", events: 1 }, day + 3);
  fresh.ack(3, { mode: "steer", events: 1 }, day + 4);
  assert.deepEqual(
    fresh.db
      .prepare("SELECT * FROM daily")
      .all()
      .map((row) => ({ ...row })),
    [{ day: "2026-12-03", turns: 1, steers: 1, urgent: 1, general: 0, low: 2 }],
  );
  fresh.close();
});

test("an ack reports the opened turn and rejects a malformed one", async () => {
  assert.equal(
    (await json("POST", "/ack", { seq: 1, turn: { mode: "nap", events: 1 } })).status,
    400,
  );
  assert.equal(
    (await json("POST", "/ack", { seq: 1, turn: { mode: "turn", events: 0 } })).status,
    400,
  );
  const before = (store.db.prepare("SELECT count(*) AS n FROM turns").get() as { n: number }).n;
  assert.equal(
    (await json("POST", "/ack", { seq: 1, turn: { mode: "turn", events: 2 } })).status,
    204,
  );
  assert.equal(
    (store.db.prepare("SELECT count(*) AS n FROM turns").get() as { n: number }).n,
    before + 1,
  );
});
