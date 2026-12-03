import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Manager, Watcher, type Notice } from "../../packages/pi-manager/extensions/manager.ts";
import { registerWorkerReply } from "../../packages/pi-manager/extensions/pi-reply.ts";
import {
  recordReply,
  restartDelay,
  restartLimit,
} from "../../packages/pi-manager/extensions/replies.ts";
import { Rex, tag, type RexEvent, type Status } from "../../packages/pi-manager/extensions/rex.ts";

const block = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const owner = block(1);
const alpha = block(3);

class World extends Rex {
  readonly bus = new EventEmitter();
  readonly states = new Map<string, Status>();
  at = 0;
  constructor() {
    super("s");
  }
  override async snapshot() {
    return {
      session_id: "s",
      revision: 1,
      windows: [
        {
          window_id: "w:alpha",
          label: "1 alpha",
          layers: [
            {
              blocks: [
                {
                  block_id: alpha,
                  label: tag(owner, 1, "pi", 7),
                  creator_name: "com.superlogical.terminal",
                },
              ],
            },
          ],
        },
      ],
    };
  }
  override async status(id: string) {
    return this.states.get(id);
  }
  override async exit() {
    return undefined;
  }
  override async resume() {
    return [];
  }
  override async format() {
    return "terminal says: all done";
  }
  override async *events(signal: AbortSignal): AsyncGenerator<RexEvent> {
    for await (const [event] of on(this.bus, "rex", { signal })) yield event;
  }
  push(state: string) {
    const record = { state, updated_at: new Date(1_760_000_000_000 + ++this.at).toISOString() };
    this.states.set(alpha, record);
    this.bus.emit("rex", { type: "status", block: alpha, record } satisfies RexEvent);
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the simulated world");
    await wait(5);
  }
}

async function world(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "manager-outcomes-"));
  const saved = { agent: process.env.PI_CODING_AGENT_DIR, block: process.env.REX_BLOCK };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.REX_BLOCK = alpha;
  const rex = new World();
  rex.states.set(alpha, { state: "idle", updated_at: new Date(1_760_000_000_000).toISOString() });
  const manager = new Manager(rex, owner, dir);
  const notices: Notice[] = [];
  const controller = new AbortController();
  const watching = new Watcher(
    manager,
    (notice) => notices.push(notice),
    () => {},
  ).run(controller.signal);
  t.after(async () => {
    controller.abort();
    await watching;
    process.env.PI_CODING_AGENT_DIR = saved.agent;
    if (saved.block === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = saved.block;
    await rm(dir, { recursive: true, force: true });
  });
  await wait(30);

  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const branch: unknown[] = [];
  const resumes: string[] = [];
  const timers: { delay: number; run: () => void }[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, delay: number) => {
    timers.push({ delay, run });
    return { unref() {} };
  }) as unknown as typeof setTimeout);
  const pi = {
    getFlag: () => "worker",
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      hooks.set(name, handler),
    sendMessage: ({ content }: { content: string }) => resumes.push(content),
  } as unknown as ExtensionAPI;
  registerWorkerReply(pi);
  const ctx = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { getEditorText: () => "" },
    sessionManager: {
      getBranch: () => branch,
      getSessionFile: () => session,
    },
  };
  const session = join(dir, "session.jsonl");
  await writeFile(session, JSON.stringify({ type: "session", id: "replay" }) + "\n");
  let n = 0;
  async function run(result: { error?: string; text?: string }) {
    await hooks.get("agent_start")!({}, ctx);
    rex.push("working");
    const entry = {
      type: "message",
      id: `m${++n}`,
      parentId: n > 1 ? `m${n - 1}` : null,
      message: {
        role: "assistant",
        stopReason: result.error ? "error" : "stop",
        errorMessage: result.error,
        content: result.text ? [{ type: "text", text: result.text }] : [],
      },
    };
    branch.push(entry);
    await appendFile(session, JSON.stringify(entry) + "\n");
    await hooks.get("agent_settled")!({ aborted: false }, ctx);
    rex.push("done");
    await wait(40);
  }
  return { rex, manager, notices, resumes, timers, run };
}

test("a provider outage resumes the worker automatically and never reports done", async (t) => {
  const w = await world(t);
  await w.run({ error: "503 service unavailable" });
  assert.deepEqual(w.notices, []);
  assert.equal(w.timers.length, 1);
  assert.equal(w.timers[0].delay, restartDelay(1));
  w.timers[0].run();
  assert.match(w.resumes[0], /Continue the assigned task/);
  await w.run({ text: "migration finished" });
  await until(() => w.notices.length === 1);
  assert.equal(w.notices[0].state, "done");
  assert.equal(w.notices[0].report.text, "migration finished");
});

test("five consecutive failures block the worker and wake the manager once", async (t) => {
  const w = await world(t);
  for (let attempt = 1; attempt <= restartLimit; attempt++) {
    await w.run({ error: "fetch failed: connection refused" });
    if (attempt < restartLimit) w.timers.at(-1)!.run();
  }
  await until(() => w.notices.length === 1);
  await wait(60);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].state, "blocked");
  assert.equal(w.notices[0].kind, "restart_limit");
  assert.match(w.notices[0].reason!, /5 consecutive times/);
  assert.deepEqual(
    w.timers.map(({ delay }) => delay),
    [30_000, 60_000, 120_000, 240_000],
  );
  assert.equal(w.resumes.length, restartLimit - 1);
});

test("a late reply from an older worker incarnation cannot overwrite the current one", async (t) => {
  const w = await world(t);
  const tab = await w.manager.tab(1);
  await recordReply(
    w.manager.journal(tab),
    { text: "new run: still migrating", source: "stop-hook" },
    `${Date.now()}-new`,
  );
  w.rex.push("done");
  await until(() => w.notices.length === 1);
  await recordReply(
    w.manager.journal(tab),
    { text: "old run: done", source: "stop-hook" },
    `${Date.now() - 60_000}-old`,
  );
  await recordReply(
    w.manager.journal(tab),
    { text: "new run: finished", source: "stop-hook" },
    `${Date.now()}-new`,
  );
  w.rex.push("working");
  w.rex.push("done");
  await until(() => w.notices.length === 2);
  assert.deepEqual(
    w.notices.map((notice) => notice.report.text),
    ["new run: still migrating", "new run: finished"],
  );
});
