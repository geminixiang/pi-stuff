import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const fallback = { level: "general", filter: { prefix: { source: "" } } };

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

test("only the first matching rule assigns a level", () => {
  const parsed = parseRules(rules);
  assert.equal(classify(parsed, message("a", { chattype: "single" })), "urgent");
  assert.equal(classify(parsed, message("b", { mentionsme: true })), "urgent");
  assert.equal(classify(parsed, message("c", { sender: "Monitoring alert" })), "urgent");
  assert.equal(classify(parsed, message("d")), "low");
  assert.equal(classify(parsed, message("e", { type: "com.beeper.bridge.state" })), undefined);
  assert.equal(classify([], message("f")), undefined);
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
  fresh.setRules("pi-stuff", []);
  fresh.add(JSON.stringify(message("new")));
  assert.deepEqual(fresh.pending("pi-stuff"), []);
  fresh.setRules("pi-stuff", [fallback]);
  assert.deepEqual(
    fresh.pending("pi-stuff")!.map(({ event }) => event.id),
    ["new"],
  );
  fresh.close();
});

test("levels are kept as first classified and opened turns are counted per day", () => {
  const fresh = openStore(":memory:");
  fresh.setRules("manager", [{ level: "low", filter: { exact: { source: "beeper" } } }]);
  const day = Date.parse("2026-12-03T12:00:00");
  fresh.add(JSON.stringify(message("a")));
  fresh.add(JSON.stringify(message("b", { chattype: "single" })));
  assert.deepEqual(
    fresh.pending("manager", day)!.map(({ level }) => level),
    ["low", "low"],
  );
  fresh.setRules("manager", [{ level: "urgent", filter: { exact: { chattype: "single" } } }]);
  assert.deepEqual(
    fresh.pending("manager", day + 1)!.map(({ level }) => level),
    ["low", "low"],
  );
  fresh.add(JSON.stringify(message("c", { chattype: "single" })));
  assert.deepEqual(
    fresh.pending("manager", day + 2)!.map(({ level }) => level),
    ["low", "low", "urgent"],
  );
  fresh.ack("manager", 2, { mode: "turn", events: 1 }, day + 3);
  fresh.ack("manager", 3, { mode: "steer", events: 1 }, day + 4);
  assert.deepEqual(
    fresh.db
      .prepare("SELECT * FROM daily")
      .all()
      .map((row) => ({ ...row })),
    [
      {
        day: "2026-12-03",
        subscription: "manager",
        turns: 1,
        steers: 1,
        urgent: 1,
        general: 0,
        low: 2,
      },
    ],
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
  const count = store.db.prepare("SELECT count(*) AS n FROM turns");
  const before = count.get()?.n;
  assert.ok(typeof before === "number");
  const ack = { seq: 1e9, turn: { mode: "turn", events: 2 } };
  assert.equal((await json("POST", "/ack", ack)).status, 204);
  assert.equal((await json("POST", "/ack", ack)).status, 204);
  assert.equal((await json("POST", "/ack", { ...ack, seq: 1 })).status, 204);
  assert.equal(count.get()?.n, before + 1);
});

test("each subscription has its own rules and cursor and receives every matching event", async () => {
  const other = (method: string, path: string, body?: unknown) =>
    fetch(`${base}/subscriptions/pi-stuff${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  assert.equal((await other("GET", "/rules")).status, 404);
  assert.equal((await other("GET", "/events")).status, 404);
  assert.equal((await other("POST", "/ack", { seq: 1 })).status, 404);
  assert.equal(
    (await other("PUT", "/rules", [{ level: "urgent", filter: { exact: { subject: "#pi" } } }]))
      .status,
    204,
  );
  assert.equal(
    (
      await fetch(`${base}/subscriptions/Bad/rules`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "[]",
      })
    ).status,
    400,
  );
  await post(message("s1", { subject: "#pi" }));
  const mine = (await (await other("GET", "/events")).json()) as {
    events: { seq: number; level: string; event: { id: string } }[];
  };
  const theirs = await pull();
  assert.deepEqual(
    mine.events.map(({ event, level }) => [event.id, level]),
    [["s1", "urgent"]],
  );
  assert.deepEqual(
    theirs.map(({ event, level }) => [event.id, level]),
    [["s1", "low"]],
  );
  assert.equal(
    (await other("POST", "/ack", { seq: mine.events[0].seq, turn: { mode: "turn", events: 1 } }))
      .status,
    204,
  );
  assert.deepEqual(
    (await pull()).map(({ event }) => event.id),
    ["s1"],
  );
  assert.equal((await json("POST", "/ack", { seq: theirs[0].seq })).status, 204);
  await post(message("s2"));
  const next = other("GET", "/events");
  assert.deepEqual(
    (await pull()).map(({ event }) => event.id),
    ["s2"],
  );
  await post(message("s3", { subject: "#pi" }));
  assert.deepEqual(await (await next).json(), {
    events: [
      {
        seq: store.db.prepare("SELECT max(seq) AS seq FROM events").get()?.seq,
        level: "urgent",
        event: message("s3", { subject: "#pi" }),
      },
    ],
  });
  assert.equal(
    store.db
      .prepare(`
    SELECT count(*) AS n FROM classified JOIN events USING (seq)
    WHERE subscription = 'pi-stuff' AND id = 's2'
  `)
      .get()?.n,
    0,
  );
  const counted = store.db
    .prepare(
      "SELECT subscription, sum(turns) AS turns FROM daily GROUP BY subscription ORDER BY subscription",
    )
    .all()
    .map((row) => ({ ...row }));
  assert.ok(counted.some((row) => row.subscription === "pi-stuff" && row.turns === 1));
});

test("a database from the single-subscription schema is upgraded in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "mgrd-"));
  const path = join(dir, "state.db");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
      source TEXT GENERATED ALWAYS AS (event ->> '$.source') STORED NOT NULL,
      id TEXT GENERATED ALWAYS AS (event ->> '$.id') STORED NOT NULL,
      received_at INTEGER NOT NULL, UNIQUE (source, id)) STRICT;
    CREATE TABLE subscription (name TEXT PRIMARY KEY CHECK (name = 'manager'),
      rules TEXT NOT NULL CHECK (json_valid(rules)), cursor INTEGER NOT NULL) STRICT;
    CREATE TABLE classified (seq INTEGER PRIMARY KEY REFERENCES events (seq),
      level TEXT NOT NULL CHECK (level IN ('urgent', 'general', 'low')), at INTEGER NOT NULL) STRICT;
    CREATE TABLE turns (at INTEGER NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('turn', 'steer')),
      events INTEGER NOT NULL CHECK (events > 0)) STRICT;
    CREATE VIEW daily AS SELECT 1 AS day;
  `);
  const at = Date.parse("2026-12-03T12:00:00");
  for (const id of ["a", "b"])
    old
      .prepare("INSERT INTO events (event, received_at) VALUES (?, ?)")
      .run(JSON.stringify(message(id)), at);
  old.prepare("INSERT INTO subscription VALUES ('manager', ?, 1)").run(JSON.stringify(rules));
  old.prepare("INSERT INTO classified VALUES (1, 'urgent', ?)").run(at);
  old.prepare("INSERT INTO turns VALUES (?, 'turn', 1)").run(at);
  old.close();

  const upgraded = openStore(path);
  assert.deepEqual(upgraded.rules("manager"), [...rules, fallback]);
  assert.deepEqual(
    upgraded.pending("manager", at)!.map(({ event }) => event.id),
    ["b"],
  );
  assert.deepEqual(
    upgraded.db
      .prepare("SELECT * FROM daily")
      .all()
      .map((row) => ({ ...row })),
    [
      {
        day: "2026-12-03",
        subscription: "manager",
        turns: 1,
        steers: 0,
        urgent: 1,
        general: 0,
        low: 1,
      },
    ],
  );
  upgraded.close();
  const reopened = openStore(path);
  assert.equal(
    (reopened.db.prepare("SELECT count(*) AS n FROM turns").get() as { n: number }).n,
    1,
  );
  reopened.close();
  rmSync(dir, { recursive: true });
});

test("v1 manager levels survive upgrade, revert and re-upgrade", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mgrd-v1-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "state.db");
  const v1 = openStore(path);
  v1.setRules("manager", rules);
  v1.setRules("secondary", []);
  const inputs = [
    message("urgent", { mentionsme: true }),
    message("low"),
    message("general", { source: "other" }),
  ];
  for (const input of inputs) v1.add(JSON.stringify(input));
  v1.db.exec("PRAGMA user_version = 1");
  v1.close();

  const expected = inputs.map((input) => classify(parseRules(rules), input) ?? "general");
  assert.deepEqual(expected, ["urgent", "low", "general"]);
  const upgraded = openStore(path);
  assert.equal(upgraded.db.prepare("PRAGMA user_version").get()?.user_version, 2);
  assert.deepEqual(
    upgraded.pending("manager")?.map(({ level }) => level),
    expected,
  );
  assert.deepEqual(upgraded.pending("secondary"), []);
  upgraded.ack("manager", 1, { mode: "turn", events: 1 });
  const daily = upgraded.db.prepare("SELECT * FROM daily").all();
  upgraded.close();

  const reverted = new DatabaseSync(path);
  reverted.exec("PRAGMA user_version = 1");
  assert.deepEqual(reverted.prepare("SELECT * FROM daily").all(), daily);
  assert.equal(
    reverted.prepare("SELECT cursor FROM subscription WHERE name = 'manager'").get()?.cursor,
    1,
  );
  reverted.close();

  const reopened = openStore(path);
  try {
    assert.deepEqual(reopened.rules("manager"), [...rules, fallback]);
    assert.deepEqual(
      reopened.pending("manager")?.map(({ level }) => level),
      expected.slice(1),
    );
    assert.deepEqual(reopened.db.prepare("SELECT * FROM daily").all(), daily);
  } finally {
    reopened.close();
  }
});

test("the store refuses a newer database without changing it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mgrd-future-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "state.db");
  const future = new DatabaseSync(path);
  t.after(() => future.close());
  future.exec("PRAGMA user_version = 3");
  assert.throws(() => openStore(path), /unsupported mgrd schema version 3/i);
  assert.equal(future.prepare("PRAGMA user_version").get()?.user_version, 3);
  assert.deepEqual(future.prepare("SELECT name FROM sqlite_schema").all(), []);
  assert.equal(future.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
});
