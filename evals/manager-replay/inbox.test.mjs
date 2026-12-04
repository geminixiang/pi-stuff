import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import eventloop from "../../packages/pi-eventloop/extensions/index.ts";
import { pending } from "../../packages/pi-eventloop/extensions/queue.ts";
import { inboxEvents, inboxMetrics } from "./inbox.mjs";
import fixture from "./fixture.ts";
import { check, replayName } from "./replay.mjs";

const scenarios = JSON.parse(readFileSync(new URL("./scenarios.json", import.meta.url), "utf8"));
for (const scenario of scenarios.filter(({ inbox }) => inbox))
  test(scenario.id, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "inbox-replay-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    t.after(() => {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      rmSync(dir, { recursive: true });
    });
    t.mock.timers.enable({ apis: ["setInterval"] });
    const bus = new EventEmitter();
    const hooks = new EventEmitter();
    let batch;
    let ack;
    eventloop(
      {
        events: bus,
        on: hooks.on.bind(hooks),
        registerTool: ({ execute }) => {
          ack = (ids) => execute("call", { ids });
        },
        getActiveTools: () => [],
        setActiveTools() {},
        sendMessage: ({ content }) => {
          batch = JSON.parse(content.split("\n").at(-1));
        },
      },
      (_method, _path, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    hooks.emit(
      "session_start",
      {},
      {
        isIdle: () => true,
        hasPendingMessages: () => false,
        ui: { getEditorText: () => "", setStatus() {} },
      },
    );
    bus.emit("pi-stuff:role", { role: "manager" });
    for (const event of await inboxEvents(join(dir, "seen"), scenario.inbox)) {
      bus.emit("pi-stuff:eventloop:enqueue", { event, accept() {} });
    }
    const delivered = [];
    let turns = 0;
    while (
      pending(join(dir, "eventloop.jsonl")).length &&
      turns <= scenario.inbox.historicalCount
    ) {
      batch = undefined;
      t.mock.timers.tick(100);
      assert.ok(batch?.length);
      turns++;
      delivered.push(...batch);
      await ack(batch.map(({ id }) => id));
      hooks.emit("agent_settled", {});
    }
    const metrics = inboxMetrics(delivered, turns, scenario.inbox);
    t.diagnostic(JSON.stringify(metrics));
    assert.deepEqual(check(scenario, [metrics]), { missing: [], forbidden: [] });
  });

test(
  "the RPC replay fixture handles named delivery without the legacy journal",
  { timeout: 2000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "named-replay-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    const events = new EventEmitter();
    const hooks = new EventEmitter();
    const commands = new Map();
    let send;
    const delivered = new Promise((resolve) => {
      send = resolve;
    });
    t.after(() => {
      hooks.emit("session_shutdown");
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      rmSync(dir, { recursive: true });
    });
    fixture({
      events,
      on: hooks.on.bind(hooks),
      registerFlag() {},
      getFlag: (name) =>
        name === "replay-actions"
          ? fileURLToPath(new URL("./actions.json", import.meta.url))
          : join(dir, "actions.jsonl"),
      registerCommand: (name, spec) => commands.set(name, spec.handler),
      registerTool() {},
      getActiveTools: () => [],
      setActiveTools() {},
      sendMessage: send,
    });
    hooks.emit(
      "session_start",
      {},
      {
        isIdle: () => true,
        ui: { setStatus() {} },
      },
    );
    events.emit("pi-stuff:role", { role: "manager", name: replayName });
    const scenario = scenarios.find(({ inbox }) => inbox);
    await commands.get("replay-tick")(JSON.stringify({ at: 0, events: [], inbox: scenario.inbox }));
    const message = await delivered;
    assert.equal(message.customType, "manager-urgent");
    const batch = JSON.parse(message.content.split("\n").at(-1));
    assert.deepEqual(check(scenario, [inboxMetrics(batch, 1, scenario.inbox)]), {
      missing: [],
      forbidden: [],
    });
    assert.equal(existsSync(join(dir, "eventloop.jsonl")), false);
  },
);
