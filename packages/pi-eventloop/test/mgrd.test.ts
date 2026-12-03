import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import eventloop from "../extensions/index.ts";
import { subscribe, type Pulled, type Transport } from "../extensions/mgrd.ts";

const pulled = (seq: number, level: Pulled["level"]): Pulled => ({
  seq,
  level,
  event: { id: `e${seq}`, source: "beeper" },
});

function scripted(batches: Pulled[][]) {
  const acks: number[] = [];
  const transport: Transport = (method, _path, signal, body) => {
    if (method === "POST") {
      acks.push((JSON.parse(body!) as { seq: number }).seq);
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
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

function harness(t: { after: (fn: () => void) => void }, transport: Transport, idle = true) {
  const dir = mkdtempSync(join(tmpdir(), "eventloop-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const sent: { type: string; options: unknown }[] = [];
  const status = new Map<string, string | undefined>();
  const ctx = {
    hasUI: true,
    isIdle: () => idle,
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
    sendMessage: ({ customType }: { customType: string }, options: unknown) =>
      sent.push({ type: customType, options }),
    registerTool: () => {},
  } as unknown as ExtensionAPI;
  eventloop(pi, transport);
  hooks.emit("session_start", {}, ctx);
  events.emit("pi-stuff:role", { role: "manager" });
  t.after(() => {
    events.emit("pi-stuff:role", { role: "worker" });
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true });
  });
  return { hooks, sent, status };
}

test("only urgent events start a turn; general and low wait for the next natural turn", async (t) => {
  const { transport, acks } = scripted([
    [pulled(1, "low"), pulled(2, "general"), pulled(3, "low")],
    [pulled(4, "urgent")],
  ]);
  const h = harness(t, transport);
  await settle();
  assert.deepEqual(
    h.sent.map(({ type, options }) => [type, options]),
    [
      ["manager-general", { deliverAs: "followUp", triggerTurn: false }],
      ["manager-low", { deliverAs: "followUp", triggerTurn: false }],
      ["manager-urgent", { deliverAs: "followUp", triggerTurn: true }],
    ],
  );
  assert.deepEqual(acks, [3, 4]);
  assert.equal(h.status.get("manager-events"), "events: 1 general · 2 low");
  h.hooks.emit("agent_start", {});
  assert.equal(h.status.get("manager-events"), undefined);
});

test("an urgent event during a run steers into it", async (t) => {
  const { transport } = scripted([[pulled(1, "urgent")]]);
  const h = harness(t, transport, false);
  await settle();
  assert.deepEqual(
    h.sent.map(({ options }) => options),
    [{ deliverAs: "steer" }],
  );
});

test("an unreachable mgrd is reported once and retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const states: boolean[] = [];
  let calls = 0;
  const controller = new AbortController();
  const done = subscribe(
    controller.signal,
    () => {},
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
