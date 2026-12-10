import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import eventloop from "../extensions/index.ts";
import { retryMs, subscribe, type Pulled, type Transport } from "../extensions/mgrd.ts";

const pulled = (seq: number, level: Pulled["level"]): Pulled => ({
  seq,
  level,
  event: { id: `e${seq}`, source: "beeper" },
});

function scripted(batches: Pulled[][], failAcks = 0, instructions?: Record<string, string>) {
  const acks: unknown[] = [];
  const transport: Transport = (method, path, signal, body) => {
    if (path === "/subscriptions")
      return Promise.resolve({
        status: 200,
        body: JSON.stringify([{ name: "manager", cursor: 0 }]),
      });
    if (path.endsWith("/instructions"))
      return Promise.resolve({ status: 200, body: JSON.stringify(instructions ?? {}) });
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
  autoComplete = true,
  branch: { type: string; customType: string; details: unknown }[] = [],
  reason = "startup",
) {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const sent: [string, unknown][] = [];
  const contents: string[] = [];
  const status = new Map<string, string | undefined>();
  const ctx = {
    hasUI: true,
    sessionManager: { getBranch: () => branch },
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
      { customType, content, details }: { customType: string; content: string; details: unknown },
      options: unknown,
    ) => {
      sent.push([customType, options]);
      contents.push(content);
      branch.push({ type: "custom_message", customType, details });
      if (autoComplete && customType === "manager-urgent") queueMicrotask(() => finish("stop"));
    },
  } as unknown as ExtensionAPI;
  eventloop(pi, transport);
  hooks.emit("session_start", { reason }, ctx);
  events.emit("pi-stuff:role", { role: "manager", name: "manager" });
  t.after(() => {
    events.emit("pi-stuff:role", { role: "worker" });
  });
  function finish(
    stopReason: "stop" | "error",
    content = contents[sent.findLastIndex(([type]) => type === "manager-urgent")],
  ) {
    hooks.emit("agent_end", {
      messages: [
        ...(content === undefined
          ? []
          : [{ role: "custom", customType: "manager-urgent", content }]),
        { role: "assistant", stopReason },
      ],
    });
    hooks.emit("agent_settled", {});
  }
  return { events, hooks, sent, contents, status, finish };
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
  assert.equal(h.status.get("manager-events"), "· events 1 general · 2 low");
  h.hooks.emit("agent_start", {});
  assert.equal(h.status.get("manager-events"), undefined);
});

test("a provider error holds the mixed batch until another run can be steered", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, acks } = scripted([[pulled(1, "urgent"), pulled(2, "general")]]);
  const state = { idle: true };
  const h = harness(t, transport, state, false);
  await settle();
  assert.equal(h.sent.length, 2);
  h.finish("error");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(10_000);
    await settle();
  }
  assert.deepEqual(acks, []);
  assert.equal(h.sent.length, 2);
  h.hooks.emit("input", { source: "interactive" });
  await settle();
  assert.equal(h.sent.length, 2);
  state.idle = false;
  h.hooks.emit("agent_start", {});
  await settle();
  assert.deepEqual(h.contents, [h.contents[0], h.contents[1], h.contents[0]]);
  assert.deepEqual(acks, []);
  h.finish("stop");
  await settle();
  assert.deepEqual(acks, [{ seq: 2, turn: { mode: "steer", events: 1 } }]);
});

test("new urgent events steer into the original turn while its ack is pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const batches = [[pulled(1, "urgent")], [pulled(1, "urgent")]];
  const { transport, acks } = scripted(batches);
  const h = harness(t, transport, undefined, false);
  await settle();
  h.hooks.emit("agent_start", {});
  assert.equal(h.sent.length, 1);
  batches.push(
    [pulled(1, "urgent"), pulled(2, "urgent"), pulled(3, "general")],
    [pulled(1, "urgent"), pulled(2, "urgent"), pulled(3, "general")],
  );
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(h.sent, [
    ["manager-urgent", { deliverAs: "followUp", triggerTurn: true }],
    ["manager-urgent", { deliverAs: "steer", triggerTurn: true }],
    ["manager-general", { deliverAs: "followUp", triggerTurn: false }],
  ]);
  h.hooks.emit("agent_end", {
    messages: [
      ...h.contents
        .slice(0, 2)
        .map((content) => ({ role: "custom", customType: "manager-urgent", content })),
      { role: "assistant", stopReason: "error" },
    ],
  });
  h.hooks.emit("agent_settled", {});
  batches.push([pulled(1, "urgent"), pulled(2, "urgent"), pulled(3, "general"), pulled(4, "low")]);
  t.mock.timers.tick(100);
  await settle();
  assert.equal(h.sent.length, 4);
  assert.equal(h.sent[3][0], "manager-low");
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(acks, []);
  assert.equal(h.sent.length, 4);
});

test("resume replays urgent only within a running session; new starts a fresh turn", async (t) => {
  const batch = [pulled(1, "urgent"), pulled(2, "general"), pulled(3, "low")];
  const { transport, acks } = scripted([batch]);
  const branch: Parameters<typeof harness>[4] = [];
  const h = harness(t, transport, undefined, false, branch);
  await settle();
  h.finish("error");
  h.hooks.emit("session_shutdown", {});
  assert.deepEqual(acks, []);
  const resumed = scripted([batch]);
  const state = { idle: true };
  const restored = harness(t, resumed.transport, state, false, branch, "resume");
  await settle();
  assert.equal(restored.sent.length, 0);
  assert.deepEqual(resumed.acks, []);
  state.idle = false;
  restored.hooks.emit("agent_start", {});
  await settle();
  assert.deepEqual(
    restored.sent.map(([type]) => type),
    ["manager-urgent"],
  );
  assert.equal(branch.filter(({ customType }) => customType === "manager-general").length, 1);
  assert.equal(branch.filter(({ customType }) => customType === "manager-low").length, 1);
  assert.deepEqual(resumed.acks, []);
  restored.finish("stop");
  await settle();
  assert.deepEqual(resumed.acks, [{ seq: 3, turn: { mode: "steer", events: 1 } }]);
  restored.hooks.emit("session_shutdown", {});
  const fresh = scripted([batch]);
  const other = harness(t, fresh.transport, undefined, true, [], "new");
  await settle();
  assert.deepEqual(
    other.sent.map(([type]) => type),
    ["manager-urgent", "manager-general", "manager-low"],
  );
  assert.deepEqual(fresh.acks, [{ seq: 3, turn: { mode: "turn", events: 1 } }]);
});

test("a new urgent in the same pull starts the run that can carry a restored urgent", async (t) => {
  const { transport, acks } = scripted([[pulled(1, "urgent"), pulled(2, "urgent")]]);
  const state = { idle: true };
  const branch = [
    {
      type: "custom_message",
      customType: "manager-urgent",
      details: { subscription: "manager", sequences: [1] },
    },
  ];
  const h = harness(t, transport, state, false, branch, "reload");
  await settle();
  assert.deepEqual(h.sent, [["manager-urgent", { deliverAs: "followUp", triggerTurn: true }]]);
  assert.match(h.contents[0], /e2/);
  state.idle = false;
  h.hooks.emit("agent_start", {});
  await settle();
  assert.deepEqual(h.sent[1], ["manager-urgent", { deliverAs: "steer", triggerTurn: true }]);
  assert.match(h.contents[1], /e1/);
  assert.deepEqual(acks, []);
  h.hooks.emit("agent_end", {
    messages: [
      ...h.contents.map((content) => ({ role: "custom", customType: "manager-urgent", content })),
      { role: "assistant", stopReason: "stop" },
    ],
  });
  h.hooks.emit("agent_settled", {});
  await settle();
  assert.deepEqual(acks, [
    { seq: 1, turn: { mode: "steer", events: 1 } },
    { seq: 2, turn: { mode: "turn", events: 1 } },
  ]);
});

test("an urgent event already in an interrupted run still acknowledges", async (t) => {
  const { transport, acks } = scripted([[pulled(1, "urgent")]]);
  const h = harness(t, transport, undefined, false);
  await settle();
  h.hooks.emit("agent_end", {
    messages: [
      { role: "custom", customType: "manager-urgent", content: h.contents[0] },
      { role: "assistant", stopReason: "aborted" },
    ],
  });
  h.hooks.emit("agent_settled", { aborted: true });
  await settle();
  assert.deepEqual(acks, [{ seq: 1, turn: { mode: "turn", events: 1 } }]);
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

test("a committed ack with a lost response is not posted twice or handed to Pi twice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: number[] = [];
  const { transport } = scripted([[pulled(1, "urgent")], [pulled(2, "low")]]);
  const h = harness(t, async (method, path, signal, body) => {
    if (path === "/subscriptions")
      return {
        status: 200,
        body: JSON.stringify([
          { name: "other", cursor: 0 },
          { name: "manager", cursor: 1 },
        ]),
      };
    if (method === "POST") {
      sent.push(JSON.parse(body!).seq);
      if (sent.length === 1) throw new Error("lost response after commit");
    }
    return transport(method, path, signal, body);
  });
  await settle();
  t.mock.timers.tick(retryMs);
  await settle();
  assert.deepEqual(sent, [1, 2]);
  assert.deepEqual(
    h.sent.map(([level]) => level),
    ["manager-urgent", "manager-low"],
  );
});

test("renaming a manager aborts its old poll and sends pull and ack to each matching subscription", async (t) => {
  const calls: [string, string, unknown][] = [];
  const signals: AbortSignal[] = [];
  const got = new Set<string>();
  const h = harness(t, (method, path, signal, body) => {
    calls.push([method, path, body ? JSON.parse(body) : undefined]);
    if (method === "POST") return Promise.resolve({ status: 204, body: "" });
    if (path.endsWith("/instructions")) return Promise.resolve({ status: 200, body: "{}" });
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
    ["GET", "/subscriptions/manager/instructions", undefined],
    ["POST", "/subscriptions/manager/ack", { seq: 7 }],
    ["GET", "/subscriptions/manager/events", undefined],
    ["GET", "/subscriptions/project/events", undefined],
    ["GET", "/subscriptions/project/instructions", undefined],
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
  assert.equal(
    h.status.get("manager-mgrd"),
    "· mgrd subscription missing; PUT rules to /subscriptions/project/rules to receive events",
  );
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

test("the footer clears after reconnect even if the next event pull is still waiting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  const h = harness(t, async (_method, path, signal) => {
    calls.push(path);
    if (calls.length === 1) throw new Error("ECONNREFUSED");
    if (path === "/subscriptions")
      return { status: 200, body: JSON.stringify([{ name: "manager", cursor: 0 }]) };
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  await settle();
  assert.equal(h.status.get("manager-mgrd"), "· mgrd unavailable");
  t.mock.timers.tick(retryMs);
  await settle();
  assert.equal(h.status.get("manager-mgrd"), undefined);
  assert.deepEqual(calls, [
    "/subscriptions/manager/events",
    "/subscriptions",
    "/subscriptions/manager/events",
  ]);
  assert.equal(h.sent.length, 0);
});

test("each level carries the subscription's own instruction before its events", async (t) => {
  const { transport } = scripted([[pulled(1, "urgent"), pulled(2, "low")]], 0, {
    urgent: "Tell the user now.",
  });
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(h.contents, [
    `Tell the user now.\n${JSON.stringify([pulled(1, "urgent").event])}`,
    `Level: low\n${JSON.stringify([pulled(2, "low").event])}`,
  ]);
});

test("without instructions only the level and the events are delivered", async (t) => {
  const { transport } = scripted([[pulled(1, "urgent"), pulled(2, "general")]]);
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(h.contents, [
    `Level: urgent\n${JSON.stringify([pulled(1, "urgent").event])}`,
    `Level: general\n${JSON.stringify([pulled(2, "general").event])}`,
  ]);
  assert.deepEqual(
    h.sent.map(([, options]) => options),
    [
      { deliverAs: "followUp", triggerTurn: true },
      { deliverAs: "followUp", triggerTurn: false },
    ],
  );
});

test("an instruction read that fails delivers nothing and retries the pull", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  let broken = true;
  const h = harness(t, (method, path, signal) => {
    calls.push(`${method} ${path}`);
    if (path === "/subscriptions")
      return Promise.resolve({
        status: 200,
        body: JSON.stringify([{ name: "manager", cursor: 0 }]),
      });
    if (method === "POST") return Promise.resolve({ status: 204, body: "" });
    if (path.endsWith("/instructions")) {
      if (broken) {
        broken = false;
        return Promise.resolve({ status: 500, body: "" });
      }
      return Promise.resolve({ status: 200, body: "{}" });
    }
    if (calls.filter((call) => call.endsWith("/events")).length <= 2)
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ events: [pulled(1, "urgent")] }),
      });
    return new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve({ status: 404, body: "" })),
    );
  });
  await settle();
  assert.deepEqual(h.sent, []);
  assert.equal(h.status.get("manager-mgrd"), "· mgrd unavailable");
  t.mock.timers.tick(retryMs);
  await settle();
  assert.equal(h.sent.length, 1);
});

test("an ack rejected with 400 stops the loop, shows the error and resumes only on /manager on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: [string, string][] = [];
  let reject = true;
  const h = harness(t, (method, path, signal) => {
    if (path === "/subscriptions")
      return Promise.resolve({
        status: 200,
        body: JSON.stringify([{ name: "manager", cursor: 0 }]),
      });
    if (path.endsWith("/instructions")) return Promise.resolve({ status: 200, body: "{}" });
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
    "· mgrd rejected ack (seq is ahead of the event log); run /manager on to resume",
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

test("a manager role without a name subscribes to nothing", async (t) => {
  const calls: string[] = [];
  const h = harness(t, (method, path, signal) => {
    calls.push(`${method} ${path}`);
    return new Promise((_resolve, fail) =>
      signal.addEventListener("abort", () => fail(new Error("aborted"))),
    );
  });
  await settle();
  h.events.emit("pi-stuff:role", { role: "manager" });
  await settle();
  assert.deepEqual(calls, ["GET /subscriptions/manager/events"]);
  assert.equal(h.status.get("manager-mgrd"), undefined);
});
