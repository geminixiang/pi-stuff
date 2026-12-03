import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Manager, Watcher, type Notice } from "../../packages/pi-manager/extensions/manager.ts";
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
const session = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

class World extends Rex {
  readonly bus = new EventEmitter();
  readonly states = new Map<string, Status>();
  records: Resume[] = [];
  readonly writes: string[] = [];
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
          window_id: "w:1",
          label: "1 pi",
          layers: [
            {
              blocks: [
                {
                  block_id: pi,
                  label: tag(owner, 1, "pi"),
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
    return this.records;
  }
  override async format() {
    return "screen";
  }
  override async write(_id: string, data: string) {
    this.writes.push(data);
  }
  override async *events(signal: AbortSignal): AsyncGenerator<RexEvent> {
    for await (const [event] of on(this.bus, "rex", { signal })) yield event;
  }
  push(state: string, pid: number, msg?: string, at = ++this.at) {
    const record: Status = {
      state,
      msg,
      updated_at: new Date(1_760_000_000_000 + at * 1000).toISOString(),
      owner: { pid, name: "node" },
    };
    this.states.set(pi, record);
    this.bus.emit("rex", { type: "status", block: pi, record } satisfies RexEvent);
  }
  exited(code: number) {
    this.states.delete(pi);
    this.bus.emit("rex", { type: "exit", block: pi, code } satisfies RexEvent);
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
  const dir = await mkdtemp(join(tmpdir(), "manager-plain-pi-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
  const rex = new World();
  rex.states.set(pi, { state: "idle", updated_at: new Date(1_760_000_000_000).toISOString() });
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
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    await rm(dir, { recursive: true, force: true });
  });
  await wait(30);

  async function piSession(pid: number, id: string, messages: { text?: string; error?: string }[]) {
    const folder = join(dir, "pi", "sessions", "--work--");
    await mkdir(folder, { recursive: true });
    const lines = [
      { type: "session", id },
      ...messages.map(({ text, error }, i) => ({
        type: "message",
        id: `m${i}`,
        parentId: i ? `m${i - 1}` : null,
        timestamp: new Date(1_760_000_000_000).toISOString(),
        message: {
          role: "assistant",
          stopReason: error ? "error" : "stop",
          errorMessage: error,
          content: text ? [{ type: "text", text }] : [],
        },
      })),
    ];
    await writeFile(
      join(folder, `2026_${id}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    rex.records = [
      ...rex.records.filter((record) => record.owner.pid !== pid),
      {
        program: "pi",
        command: ["pi", "--session", id],
        owner: { pid, name: "node" },
        reported_at: new Date(1_760_000_000_000).toISOString(),
      },
    ];
  }

  return { rex, notices, piSession };
}

test("a plain Pi worker reports completion from its own session file", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), [{ text: "migration finished" }]);
  w.rex.push("working", 100);
  w.rex.push("done", 100);
  await until(() => w.notices.length === 1);
  assert.equal(w.notices[0].state, "done");
  assert.equal(w.notices[0].report.source, "pi-transcript");
  assert.equal(w.notices[0].report.text, "migration finished");
});

test("a provider error in the session becomes an error event, and nothing is resumed", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), [
    { text: "older reply" },
    { error: "503 service unavailable" },
  ]);
  w.rex.push("working", 100);
  w.rex.push("done", 100);
  await until(() => w.notices.length === 1);
  await wait(60);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].state, "error");
  assert.equal(w.notices[0].reason, "503 service unavailable");
  assert.deepEqual(w.rex.writes, []);
});

test("Pi's own error status is delivered as an error event", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), [{ error: "fetch failed" }]);
  w.rex.push("working", 100);
  w.rex.push("error", 100, "fetch failed");
  await until(() => w.notices.length === 1);
  assert.equal(w.notices[0].state, "error");
  assert.equal(w.notices[0].reason, "fetch failed");
  assert.deepEqual(w.rex.writes, []);
});

test("a Pi worker that exits without a reply is an error, even with exit code 0", async (t) => {
  const w = await world(t);
  w.rex.push("working", 100);
  w.rex.exited(0);
  await until(() => w.notices.length === 1);
  assert.equal(w.notices[0].state, "error");
  assert.match(w.notices[0].reason!, /without a reply/);
});

test("a restarted worker is read from its own session, and late events from the old process are ignored", async (t) => {
  const w = await world(t);
  await w.piSession(100, session(1), [{ text: "old process: done" }]);
  await w.piSession(200, session(3), [{ text: "new process: finished" }]);
  w.rex.push("working", 200, undefined, 10);
  w.rex.push("done", 100, undefined, 5);
  w.rex.push("done", 200, undefined, 11);
  await until(() => w.notices.length === 1);
  await wait(40);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].report.text, "new process: finished");
});
