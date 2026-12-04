import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import activate from "../extensions/index.ts";

type Entry = { type: "custom"; customType: string; data: unknown };

function harness() {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const flags: string[] = [];
  const tools: string[] = [];
  const roles: unknown[] = [];
  const names: unknown[] = [];
  const messages: string[] = [];
  let entries: Entry[] = [];
  const ctx = {
    sessionManager: { getEntries: () => entries },
    ui: { notify: (message: string) => messages.push(message) },
  };
  let command!: (args: string, context: typeof ctx) => Promise<void>;
  events.on("pi-stuff:role", ({ role, name }) => {
    roles.push(role);
    names.push(name);
  });
  activate({
    events,
    on: hooks.on.bind(hooks),
    registerFlag: (name: string) => flags.push(name),
    getFlag: () => undefined,
    registerTool: ({ name }: { name: string }) => tools.push(name),
    registerCommand(name: string, spec: { handler: typeof command }) {
      assert.equal(name, "manager");
      command = spec.handler;
    },
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as unknown as ExtensionAPI);
  const promptGuidelines: string[] = [];
  return {
    events,
    flags,
    roles,
    names,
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
  assert.deepEqual(app.roles, [undefined, "manager", "manager"]);
  assert.deepEqual(app.names, [undefined, "manager", "manager"]);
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

test("a name persists on resume, can change in place, and accepts old entries", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  const app = harness();
  await app.start([{ type: "custom", customType: "pi-manager-enabled", data: true }]);
  await app.run("on project-2");
  await assert.rejects(app.run("on Bad/Name"), /lowercase/);
  await assert.rejects(app.run("on two names"), /Use \/manager/);
  assert.deepEqual(app.names, ["manager", "project-2"]);
  assert.equal(app.entries().at(-1)?.data, "project-2");
  const resumed = harness();
  await resumed.start(app.entries());
  await resumed.run("");
  assert.match(resumed.messages.at(-1) ?? "", /project-2/);
  await resumed.run("on");
  assert.deepEqual(resumed.names, ["project-2", "manager"]);
});

test("no launch role exists: every session is an ordinary agent until /manager on", async () => {
  const plain = harness();
  await plain.start([]);
  assert.deepEqual(plain.flags, []);
  assert.deepEqual(plain.roles, [undefined]);
  assert.deepEqual(plain.guidelines(), []);
});

test("a watcher failure becomes a queued event, not only a UI notice", async (t) => {
  const saved = { block: process.env.REX_BLOCK, path: process.env.PATH };
  process.env.REX_BLOCK = "block:00000000-0000-0000-0000-000000000001";
  process.env.PATH = "/nonexistent";
  const app = harness();
  const queued: { id: string; content: string }[] = [];
  app.events.on("pi-stuff:eventloop:enqueue", ({ event }) => queued.push(event));
  t.after(async () => {
    await app.run("off");
    process.env.PATH = saved.path;
    if (saved.block === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = saved.block;
  });
  await app.start([]);
  await app.run("on");
  const deadline = Date.now() + 2000;
  while (!queued.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.match(queued[0]?.id ?? "", /^collector:worker:\d+$/);
  assert.match(queued[0].content, /Worker watcher error/);
  assert.ok(app.messages.some((message) => /pi-manager:/.test(message)));
});
