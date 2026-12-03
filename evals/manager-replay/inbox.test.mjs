import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import eventloop from "../../packages/pi-eventloop/extensions/index.ts";
import { pending } from "../../packages/pi-eventloop/extensions/queue.ts";
import { inboxEvents, inboxMetrics } from "./inbox.mjs";
import { check } from "./replay.mjs";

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
