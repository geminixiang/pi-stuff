import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import activate from "../extensions/index.ts";

function harness(role: unknown) {
  const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const events = new EventEmitter();
  const flags: string[] = [];
  const tools: string[] = [];
  const roles: unknown[] = [];
  events.on("pi-stuff:role", (value) => roles.push(value));
  activate({
    events,
    on: hooks.set.bind(hooks),
    registerFlag: (name: string) => flags.push(name),
    getFlag: (name: string) => (name === "role" ? role : undefined),
    registerTool: ({ name }: { name: string }) => tools.push(name),
  } as unknown as ExtensionAPI);
  const promptGuidelines: string[] = [];
  return {
    flags,
    roles,
    tools,
    start: () => hooks.get("session_start")?.({}),
    guidelines: () => {
      hooks.get("before_agent_start")?.({ systemPromptOptions: { promptGuidelines } });
      return promptGuidelines;
    },
  };
}

test("only the launch flag declares a role; without a pane ID no Rex tools activate", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  for (const role of [undefined, "manager", "worker"]) {
    const app = harness(role);
    await app.start();
    assert.deepEqual(app.flags, ["role"]);
    assert.deepEqual(app.roles, role ? [role] : []);
    assert.deepEqual(app.tools, []);
    assert.equal(app.guidelines().length, role === "worker" ? 1 : 0);
  }
  await assert.rejects(async () => harness("other").start(), /Expected --role/);
});
