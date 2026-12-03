import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Manager, Watcher, type Notice } from "../../packages/pi-manager/extensions/manager.ts";
import { restartDelay, restartLimit } from "../../packages/pi-manager/extensions/replies.ts";
import {
  Rex,
  tag,
  type Resume,
  type RexEvent,
  type Status,
} from "../../packages/pi-manager/extensions/rex.ts";

const block = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const owner = block(1);
const pi = block(3);
const claude = block(4);
const session = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const realTimeout = globalThis.setTimeout;

class World extends Rex {
  readonly bus = new EventEmitter();
  readonly states = new Map<string, Status>();
  readonly records = new Map<string, Resume[]>();
  readonly writes: [string, string][] = [];
  at = 0;
  constructor() {
    super("s");
  }
  override async snapshot() {
    const tab = (id: string, n: number, kind: "pi" | "claude") => ({
      window_id: `w:${n}`,
      label: `${n} ${kind}`,
      layers: [
        {
          blocks: [
            { block_id: id, label: tag(owner, n, kind), creator_name: "com.superlogical.terminal" },
          ],
        },
      ],
    });
    return { session_id: "s", revision: 1, windows: [tab(pi, 1, "pi"), tab(claude, 2, "claude")] };
  }
  override async status(id: string) {
    return this.states.get(id);
  }
  override async exit() {
    return undefined;
  }
  override async resume(id: string) {
    return this.records.get(id) ?? [];
  }
  override async format() {
    return "screen";
  }
  override async write(id: string, data: string) {
    this.writes.push([id, data]);
    this.push(id, "working", this.states.get(id)?.owner?.pid ?? 0);
  }
  override async *events(signal: AbortSignal): AsyncGenerator<RexEvent> {
    for await (const [event] of on(this.bus, "rex", { signal })) yield event;
  }
  push(
    id: string,
    state: string,
    pid: number,
    msg?: string,
    at = (this.at = Math.max(this.at + 1, Date.now() - 1_760_000_000_000)),
  ) {
    const record: Status = {
      state,
      msg,
      updated_at: new Date(1_760_000_000_000 + at).toISOString(),
      owner: { pid, name: "node" },
    };
    if (Date.parse(record.updated_at) >= Date.parse(this.states.get(id)?.updated_at ?? "1970"))
      this.states.set(id, record);
    this.bus.emit("rex", { type: "status", block: id, record } satisfies RexEvent);
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the simulated world ");
    await wait(5);
  }
}

async function world(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "manager-plain-"));
  const saved = {
    agent: process.env.PI_CODING_AGENT_DIR,
    claude: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  const timers: { delay: number; run: () => void }[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, delay = 0, ...rest: unknown[]) => {
    if (delay < restartDelay(1)) return realTimeout(run, delay, ...rest);
    timers.push({ delay, run });
    return { unref() {} };
  }) as unknown as typeof setTimeout);
  const rex = new World();
  rex.states.set(pi, { state: "idle", updated_at: new Date(1_760_000_000_000).toISOString() });
  rex.states.set(claude, { state: "idle", updated_at: new Date(1_760_000_000_000).toISOString() });
  const manager = new Manager(rex, owner, dir);
  const notices: Notice[] = [];
  const warnings: string[] = [];
  const controller = new AbortController();
  const watching = new Watcher(
    manager,
    (notice) => notices.push(notice),
    (warning) => warnings.push(warning),
  ).run(controller.signal);
  t.after(async () => {
    controller.abort();
    await watching;
    for (const [key, value] of [
      ["PI_CODING_AGENT_DIR", saved.agent],
      ["CLAUDE_CONFIG_DIR", saved.claude],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await wait(30);

  async function piSession(pid: number, id: string, text: string) {
    const folder = join(dir, "pi", "sessions", "--work--");
    await mkdir(folder, { recursive: true });
    const lines = [
      { type: "session", id },
      { type: "message", id: "a", message: { role: "assistant", content: text } },
    ];
    await writeFile(
      join(folder, `2026_${id}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    const records = (rex.records.get(pi) ?? []).filter((record) => record.owner.pid !== pid);
    rex.records.set(pi, [
      ...records,
      {
        program: "pi",
        command: ["pi", "--session", id],
        owner: { pid, name: "node" },
        reported_at: new Date(1_760_000_000_000).toISOString(),
      },
    ]);
  }

  async function claudeTranscript(pid: number, id: string, text: string, apiError = false) {
    const folder = join(dir, "claude", "projects", "-work");
    await mkdir(folder, { recursive: true });
    const lines = [
      { type: "user", message: { role: "user", content: "task" } },
      {
        type: "assistant",
        ...(apiError ? { isApiErrorMessage: true } : {}),
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
    ];
    await writeFile(
      join(folder, `${id}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    rex.records.set(claude, [
      {
        program: "claude",
        command: ["claude", "--resume", id, "--dangerously-skip-permissions"],
        owner: { pid, name: "2.1.335" },
        reported_at: new Date(1_760_000_000_000).toISOString(),
      },
    ]);
  }

  return { rex, notices, warnings, timers, piSession, claudeTranscript };
}

test("plain pi and Claude workers report completion from their native transcripts", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), "pi finished the migration");
  await w.claudeTranscript(200, session(2), "claude finished the review");
  w.rex.push(pi, "working", 100);
  w.rex.push(pi, "done", 100);
  w.rex.push(claude, "working", 200);
  w.rex.push(claude, "done", 200);
  await until(() => w.notices.length === 2);
  const byWorker = new Map(w.notices.map((notice) => [notice.worker.kind, notice]));
  assert.equal(byWorker.get("pi")?.report.text, "pi finished the migration");
  assert.equal(byWorker.get("pi")?.report.source, "pi-transcript");
  assert.equal(byWorker.get("claude")?.report.text, "claude finished the review");
  assert.equal(byWorker.get("claude")?.report.source, "claude-transcript");
  assert.deepEqual(w.warnings, []);
});

test("a provider error continues the worker after a backoff and is never reported as done", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), "older reply");
  w.rex.push(pi, "working", 100);
  w.rex.push(pi, "error", 100, "503 service unavailable");
  await until(() => w.timers.length === 1);
  assert.deepEqual(w.notices, []);
  assert.equal(w.timers[0].delay, restartDelay(1));
  w.timers[0].run();
  await until(() => w.rex.writes.length === 1);
  assert.deepEqual(w.rex.writes[0], [pi, "\x1b[200~continue\x1b[201~\r"]);
  await w.piSession(100, session(1), "recovered and finished");
  w.rex.push(pi, "done", 100);
  await until(() => w.notices.length === 1);
  assert.equal(w.notices[0].state, "done");
  assert.equal(w.notices[0].report.text, "recovered and finished");
});

test("a Claude API error in the transcript counts as a failure, not completion", async (t) => {
  const w = await world(t);
  await w.claudeTranscript(200, session(2), "API Error: 529 overloaded", true);
  w.rex.push(claude, "working", 200);
  w.rex.push(claude, "done", 200);
  await until(() => w.timers.length === 1);
  assert.deepEqual(w.notices, []);
});

test("five consecutive failures block the worker and wake the manager once", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), "older reply");
  for (let attempt = 1; attempt <= restartLimit; attempt++) {
    w.rex.push(pi, "working", 100);
    w.rex.push(pi, "error", 100, "fetch failed: connection refused");
    if (attempt < restartLimit) {
      await until(() => w.timers.length === attempt);
      w.timers[attempt - 1].run();
      await until(() => w.rex.writes.length === attempt);
    }
  }
  await until(() => w.notices.length === 1);
  await wait(60);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].state, "blocked");
  assert.equal(w.notices[0].kind, "restart_limit");
  assert.match(w.notices[0].reason!, /5 consecutive times.*connection refused/);
  assert.deepEqual(
    w.timers.map(({ delay }) => delay),
    [30_000, 60_000, 120_000, 240_000],
  );
});

test("a restarted worker is read from its own session, and late events from the old process are ignored", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), "old process: done");
  await w.piSession(200, session(3), "new process: finished");
  w.rex.push(pi, "working", 200, undefined, 10);
  w.rex.push(pi, "done", 100, undefined, 5);
  w.rex.push(pi, "done", 200, undefined, 11);
  await until(() => w.notices.length === 1);
  await wait(40);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].report.text, "new process: finished");
});
