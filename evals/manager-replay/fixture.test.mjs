import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import fixture from "./fixture.ts";
import { replayName } from "./replay.mjs";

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
    const roles = [];
    events.on("pi-stuff:role", (state) => roles.push(state));
    hooks.emit("session_start", {}, { isIdle: () => true, ui: { setStatus() {} } });
    assert.deepEqual(roles, [{ role: "manager", name: replayName }]);
    await commands.get("replay-tick")(
      JSON.stringify({ at: 0, events: [{ id: "named-1", content: { type: "worker_status" } }] }),
    );
    const message = await delivered;
    assert.equal(message.customType, "manager-urgent");
    assert.match(message.content, /named-1/);
    assert.equal(existsSync(join(dir, "eventloop.jsonl")), false);
  },
);

test("the replay runner never loads pi-manager, so it cannot reach the real mgrd or a service manager", () => {
  const runner = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(runner, /pi-manager|\/manager on/);
});
