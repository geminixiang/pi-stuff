import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import activate from "../extensions/index.ts";
import { dbPath, TaskStore } from "../extensions/store.ts";

test("task follow-up requires a verified manager role", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "tasks-attention-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const tasks = new TaskStore(dbPath(cwd));
  tasks.add({ title: "Check due task", due: "2000-01-01T00:00:00Z" });
  tasks.close();
  const events = new EventEmitter();
  const hooks = new Map<string, (event: unknown, ctx: { cwd: string }) => unknown>();
  const pi = { events, on: hooks.set.bind(hooks), registerTool() {}, registerCommand() {} };
  activate(pi as unknown as ExtensionAPI);
  const start = () => hooks.get("before_agent_start")?.({}, { cwd });
  assert.equal(await start(), undefined);
  events.emit("pi-stuff:role", { role: "worker" });
  assert.equal(await start(), undefined);
  events.emit("pi-stuff:role", { role: "manager" });
  const notice = await start();
  assert.ok(notice && typeof notice === "object" && "message" in notice);
  hooks.get("session_shutdown")?.({}, { cwd });
  assert.equal(await start(), undefined);
});
