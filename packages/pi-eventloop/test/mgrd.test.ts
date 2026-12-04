import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import eventloop from "../extensions/index.ts";
import { retryMs, subscribe, type Pulled, type Transport } from "../extensions/mgrd.ts";

const pulled = (
  seq: number,
  level: Pulled["level"],
  subject?: string,
  source = "beeper",
): Pulled => ({
  seq,
  level,
  event: { id: `e${seq}`, source, ...(subject ? { subject } : {}) },
});

function scripted(batches: Pulled[][], failAcks = 0) {
  const acks: unknown[] = [];
  const transport: Transport = (method, _path, signal, body) => {
    if (method === "POST") {
      if (failAcks-- > 0) return Promise.reject(new Error("ECONNRESET"));
      acks.push(JSON.parse(body!));
      return Promise.resolve({ status: 204, body: "" });
    }
    const next = batches.shift();
    if (next) return Promise.resolve({ status: 200, body: JSON.stringify({ events: next }) });
    return new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  };
  return { transport, acks };
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function harness(
  t: { after: (fn: () => void) => void },
  transport: Transport,
  state = { idle: true },
) {
  const dir = mkdtempSync(join(tmpdir(), "eventloop-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const sent: [string, unknown][] = [];
  const contents: string[] = [];
  const status = new Map<string, string | undefined>();
  const ctx = {
    hasUI: true,
    isIdle: () => state.idle,
    hasPendingMessages: () => false,
    ui: {
      getEditorText: () => "",
      setStatus: (key: string, text: string | undefined) => status.set(key, text),
    },
  };
  const pi = {
    events,
    getActiveTools: () => [],
    setActiveTools: () => {},
    on: hooks.on.bind(hooks),
    sendMessage: (
      { customType, content }: { customType: string; content: string },
      options: unknown,
    ) => {
      sent.push([customType, options]);
      contents.push(content);
    },
    registerTool: () => {},
  } as unknown as ExtensionAPI;
  eventloop(pi, transport);
  hooks.emit("session_start", {}, ctx);
  events.emit("pi-stuff:role", { role: "manager", name: undefined });
  t.after(() => {
    events.emit("pi-stuff:role", { role: "worker" });
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true });
  });
  return { events, hooks, sent, contents, status };
}

test("only urgent events start a turn; general and low wait for the next natural turn", async (t) => {
  const { transport, acks } = scripted([
    [pulled(1, "low"), pulled(2, "general"), pulled(3, "low")],
    [pulled(4, "urgent")],
  ]);
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(h.sent, [
    ["manager-general", { deliverAs: "followUp", triggerTurn: false }],
    ["manager-low", { deliverAs: "followUp", triggerTurn: false }],
    ["manager-urgent", { deliverAs: "followUp", triggerTurn: true }],
  ]);
  assert.deepEqual(acks, [{ seq: 3 }, { seq: 4, turn: { mode: "turn", events: 1 } }]);
  assert.equal(h.status.get("manager-events"), "events: 1 general · 2 low");
  h.hooks.emit("agent_start", {});
  assert.equal(h.status.get("manager-events"), undefined);
});

test("an urgent event during a run steers into it", async (t) => {
  const { transport, acks } = scripted([[pulled(1, "urgent")]]);
  const h = harness(t, transport, { idle: false });
  h.hooks.emit("agent_start", {});
  await settle();
  assert.deepEqual(h.sent, [["manager-urgent", { deliverAs: "steer", triggerTurn: true }]]);
  assert.deepEqual(acks, [{ seq: 1, turn: { mode: "steer", events: 1 } }]);
});

test("an urgent event during compaction waits until Pi is idle and is acknowledged only then", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = { idle: false };
  const { transport, acks } = scripted([[pulled(1, "urgent"), pulled(2, "low")]]);
  const h = harness(t, transport, state);
  await settle();
  t.mock.timers.tick(500);
  await settle();
  assert.deepEqual([h.sent, acks], [[], []]);
  state.idle = true;
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(h.sent, [
    ["manager-urgent", { deliverAs: "followUp", triggerTurn: true }],
    ["manager-low", { deliverAs: "followUp", triggerTurn: false }],
  ]);
  assert.deepEqual(acks, [{ seq: 2, turn: { mode: "turn", events: 1 } }]);
});

test("a failed ack is retried without delivering the same events again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, acks } = scripted([[pulled(1, "urgent")]], 1);
  const h = harness(t, transport);
  await settle();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(acks, [{ seq: 1, turn: { mode: "turn", events: 1 } }]);
});

test("renaming a manager aborts its old poll and sends pull and ack to each matching subscription", async (t) => {
  const calls: [string, string, unknown][] = [];
  const signals: AbortSignal[] = [];
  const got = new Set<string>();
  const h = harness(t, (method, path, signal, body) => {
    calls.push([method, path, body ? JSON.parse(body) : undefined]);
    if (method === "POST") return Promise.resolve({ status: 204, body: "" });
    if (!got.has(path)) {
      got.add(path);
      const event =
        path === "/subscriptions/manager/events" ? pulled(7, "low") : pulled(2, "general");
      return Promise.resolve({ status: 200, body: JSON.stringify({ events: [event] }) });
    }
    signals.push(signal);
    return new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve({ status: 404, body: "" })),
    );
  });
  await settle();
  h.events.emit("pi-stuff:role", { role: "manager", name: "project" });
  await settle();
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);
  assert.deepEqual(calls, [
    ["GET", "/subscriptions/manager/events", undefined],
    ["POST", "/subscriptions/manager/ack", { seq: 7 }],
    ["GET", "/subscriptions/manager/events", undefined],
    ["GET", "/subscriptions/project/events", undefined],
    ["POST", "/subscriptions/project/ack", { seq: 2 }],
    ["GET", "/subscriptions/project/events", undefined],
  ]);
  assert.deepEqual(
    h.sent.map(([type]) => type),
    ["manager-low", "manager-general"],
  );
  assert.equal(h.status.get("manager-mgrd"), undefined);
});

test("a missing named subscription is shown and retried without creating it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: [string, string][] = [];
  const h = harness(t, (method, path, signal) => {
    if (path === "/subscriptions/manager/events")
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ status: 404, body: "" })),
      );
    calls.push([method, path]);
    return Promise.resolve({ status: 404, body: "" });
  });
  h.events.emit("pi-stuff:role", { role: "manager", name: "project" });
  await settle();
  assert.equal(h.status.get("manager-mgrd"), "No mgrd subscription: project");
  t.mock.timers.tick(retryMs - 1);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls, [
    ["GET", "/subscriptions/project/events"],
    ["GET", "/subscriptions/project/events"],
  ]);
  assert.deepEqual(h.sent, []);
});

test("an unreachable mgrd is reported once and retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const states: unknown[] = [];
  let calls = 0;
  const controller = new AbortController();
  const done = subscribe(
    controller.signal,
    "manager",
    async () => undefined,
    (up) => states.push(up),
    () => {
      calls++;
      return Promise.reject(new Error("ECONNREFUSED"));
    },
  );
  await settle();
  assert.deepEqual([calls, states], [1, [false]]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(calls, 2);
  controller.abort();
  await done;
});

const delivered = (content: string | undefined) =>
  (JSON.parse(content!.slice(content!.indexOf("\n") + 1)) as { id: string }[]).map(({ id }) => id);

test("a recovered subject in the same batch does not open an urgent turn but every seq is acknowledged", async (t) => {
  const { transport, acks } = scripted([
    [pulled(1, "urgent", "bridge"), pulled(2, "general", "bridge"), pulled(3, "low")],
  ]);
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(h.sent, [
    ["manager-general", { deliverAs: "followUp", triggerTurn: false }],
    ["manager-low", { deliverAs: "followUp", triggerTurn: false }],
  ]);
  assert.deepEqual(h.contents.map(delivered), [["e2"], ["e3"]]);
  assert.deepEqual(acks, [{ seq: 3 }]);
});

test("only the newest event per source and subject is delivered; events without a subject are kept", async (t) => {
  const { transport, acks } = scripted([
    [
      pulled(1, "general", "worker/a"),
      pulled(2, "general"),
      pulled(3, "general", "worker/a", "other"),
      pulled(4, "general"),
      pulled(5, "urgent", "worker/a"),
    ],
  ]);
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(h.contents.map(delivered), [["e5"], ["e2", "e3", "e4"]]);
  assert.deepEqual(acks, [{ seq: 5, turn: { mode: "turn", events: 1 } }]);
});

test("the urgent instruction asks to inform the user and treats requests as data", async (t) => {
  const { transport } = scripted([[pulled(1, "urgent")]]);
  const h = harness(t, transport);
  await settle();
  assert.match(h.contents[0]!, /^Urgent manager events\. Tell the user what needs attention\./);
  assert.doesNotMatch(h.contents[0]!, /Handle them now/);
});

test("an ack rejected with 400 stops the loop, shows the error and resumes only on /manager on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: [string, string][] = [];
  let reject = true;
  const h = harness(t, (method, path, signal) => {
    calls.push([method, path]);
    if (method === "POST")
      return Promise.resolve(
        reject
          ? { status: 400, body: "seq is ahead of the event log\n" }
          : { status: 204, body: "" },
      );
    if (calls.filter(([m]) => m === "GET").length <= 2)
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ events: [pulled(calls.length, "low")] }),
      });
    return new Promise((_resolve, fail) =>
      signal.addEventListener("abort", () => fail(new Error("aborted"))),
    );
  });
  await settle();
  t.mock.timers.tick(retryMs * 3);
  await settle();
  assert.deepEqual(calls, [
    ["GET", "/subscriptions/manager/events"],
    ["POST", "/subscriptions/manager/ack"],
  ]);
  assert.equal(
    h.status.get("manager-mgrd"),
    "mgrd rejected ack for manager (seq is ahead of the event log); run /manager on manager to resume",
  );
  reject = false;
  h.events.emit("pi-stuff:role", { role: "manager", name: "manager" });
  await settle();
  assert.deepEqual(calls.slice(2), [
    ["GET", "/subscriptions/manager/events"],
    ["POST", "/subscriptions/manager/ack"],
    ["GET", "/subscriptions/manager/events"],
  ]);
  assert.equal(h.status.get("manager-mgrd"), undefined);
});

test("re-announcing the same manager name does not restart a healthy loop", async (t) => {
  const calls: string[] = [];
  const h = harness(t, (method, path, signal) => {
    calls.push(`${method} ${path}`);
    return new Promise((_resolve, fail) =>
      signal.addEventListener("abort", () => fail(new Error("aborted"))),
    );
  });
  await settle();
  h.events.emit("pi-stuff:role", { role: "manager", name: "manager" });
  await settle();
  assert.deepEqual(calls, ["GET /subscriptions/manager/events"]);
});
