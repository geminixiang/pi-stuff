import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import activate from "../extensions/index.ts";

const block = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

void test("uses the Rex session label alone to distinguish managers and workers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-manager-activation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "rex");
  await writeFile(
    binary,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.slice(2).join(' ') !== '--autostart=false api call target.resolve -') process.exit(1);
const { queries: [query], kinds: [kind] } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
if (kind !== 'session') process.exit(1);
const labels = ${JSON.stringify({ [block(1)]: "manager", [block(2)]: "manager", [block(3)]: "worker", [block(4)]: "custom" })};
const target = labels[query] ? { kind, label: labels[query] } : undefined;
console.log(JSON.stringify({ results: [{ query, status: target ? 'resolved' : 'not_found', target }] }));
`,
    { mode: 0o700 },
  );
  const env = ["REX_BLOCK", "PI_MANAGER_REX", "PI_MANAGER_SESSION_LABEL", "PI_MANAGER_ENABLED"];
  const previous = env.map((key) => process.env[key]);
  t.after(() => env.forEach((key, i) => set(key, previous[i])));
  function set(key: string, value?: string) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  async function check(
    owner: string | undefined,
    label: string | undefined,
    active: boolean,
    worker = false,
  ) {
    set("REX_BLOCK", owner);
    set("PI_MANAGER_SESSION_LABEL", label);
    const tools: string[] = [];
    const hooks: string[] = [];
    const api: Pick<ExtensionAPI, "registerTool" | "on"> = {
      registerTool: ({ name }) => {
        tools.push(name);
      },
      on: (event) => {
        hooks.push(event);
        return () => {
          hooks.splice(hooks.indexOf(event), 1);
        };
      },
    };
    await activate(api as ExtensionAPI);
    assert.equal(tools.includes("worker_list"), active);
    assert.deepEqual(
      hooks,
      active
        ? ["before_agent_start", "session_start", "session_shutdown"]
        : worker
          ? ["before_agent_start"]
          : [],
    );
    if (!active) assert.deepEqual(tools, []);
  }
  set("PI_MANAGER_REX", binary);
  set("PI_MANAGER_ENABLED");
  await check(block(1), undefined, true);
  await check(block(2), undefined, true);
  set("PI_MANAGER_ENABLED", "1");
  await check(undefined, undefined, false);
  await check("manager", undefined, false);
  await check(block(3), undefined, false, true);
  await check(block(4), undefined, false, true);
  await check(block(4), "custom", false, true);
  await check(block(4), "Custom", false, true);
  await check(block(1), "custom", true);
  await check(block(5), undefined, false);
  set("PI_MANAGER_REX", join(dir, "missing"));
  await check(block(1), undefined, false);
});
