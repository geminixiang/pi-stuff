import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import activate from "../extensions/index.ts";

type Entry = { type: "custom"; customType: string; data: unknown };

function harness(role?: string) {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const flags: string[] = [];
  const tools: string[] = [];
  const roles: unknown[] = [];
  const messages: string[] = [];
  let entries: Entry[] = [];
  const ctx = {
    sessionManager: { getEntries: () => entries },
    ui: { notify: (message: string) => messages.push(message) },
  };
  let command!: (args: string, context: typeof ctx) => Promise<void>;
  events.on("pi-stuff:role", ({ role }) => roles.push(role));
  activate({
    events,
    on: hooks.on.bind(hooks),
    registerFlag: (name: string) => flags.push(name),
    getFlag: (name: string) => (name === "role" ? role : undefined),
    registerTool: ({ name }: { name: string }) => tools.push(name),
    registerCommand(name: string, spec: { handler: typeof command }) {
      assert.equal(name, "manager");
      command = spec.handler;
    },
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI);
  const promptGuidelines: string[] = [];
  return {
    flags,
    roles,
    tools,
    messages,
    entries: () => entries,
    run: (args: string) => command(args, ctx),
    start: async (state: Entry[] = entries) => {
      entries = state;
      for (const handler of hooks.listeners("session_start")) await handler({}, ctx);
    },
    guidelines: () => {
      hooks.emit("before_agent_start", { systemPromptOptions: { promptGuidelines } });
      return promptGuidelines;
    },
  };
}

test("manager mode is off by default, changes in place, and follows the session entry", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  const app = harness();
  await app.start();
  await app.run("");
  assert.match(app.messages.at(-1)!, /Manager is off/);
  await app.run("on");
  await app.run("on");
  assert.equal(app.entries().length, 1);
  assert.deepEqual(app.roles, [undefined, "manager"]);
  assert.deepEqual(app.tools, []);
  const resumed = harness();
  await resumed.start(app.entries());
  await resumed.run("");
  assert.match(resumed.messages.at(-1)!, /Manager is on/);
  await resumed.run("off");
  assert.deepEqual(resumed.roles, ["manager", undefined]);
  await app.start(resumed.entries());
  await app.run("");
  assert.match(app.messages.at(-1)!, /Manager is off/);
  await app.start([]);
  assert.deepEqual(app.entries(), []);
  assert.equal(app.roles.at(-1), undefined);
  await assert.rejects(app.run("invalid"), /Use \/manager/);
});

test("a launcher-assigned worker cannot activate manager mode or inherit it", async () => {
  const worker = harness("worker");
  await worker.start([{ type: "custom", customType: "pi-manager-enabled", data: true }]);
  assert.deepEqual(worker.flags, ["role"]);
  assert.deepEqual(worker.roles, ["worker"]);
  assert.deepEqual(worker.tools, []);
  assert.equal(worker.guidelines().length, 1);
  await assert.rejects(worker.run("on"), /launcher-assigned role/);
  await assert.rejects(harness("manager").start(), /Expected --role worker/);
});
