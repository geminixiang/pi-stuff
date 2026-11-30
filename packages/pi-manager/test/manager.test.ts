import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Manager, Watcher, type Notice } from "../extensions/manager.ts";
import { fromJournal, legacyPi, recordReply } from "../extensions/replies.ts";
import { parseEvent, Rex, tag, type RexEvent, type Status, type View } from "../extensions/rex.ts";
import { agentsArgs, configuredCommand, workerEnv } from "../extensions/worker.ts";

const full = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const owner = full(1);
const foreign = full(2);
const a = full(3);
const b = full(4);
const timestamp = (n: number) => new Date(1_760_000_000_000 + n).toISOString();
const record = (state: string, n: number): Status => ({ state, updated_at: timestamp(n) });
const window = (id: string, label: string, key: string) => ({
  window_id: `w:${id}`,
  label,
  layers: [
    {
      blocks: [
        {
          block_id: id,
          label: key,
          creator_name: "com.superlogical.terminal",
        },
      ],
    },
  ],
});

class Scratch extends Rex {
  readonly bus = new EventEmitter();
  readonly states = new Map<string, Status>();
  readonly writes = new Map<string, string>();
  readonly exits = new Map<string, number>();
  calls = 0;
  reads = 0;
  closes = 0;
  view: View = {
    session_id: "s",
    revision: 1,
    windows: [
      window(a, "1 mine", tag(owner, 1, "agy", 16)),
      window(b, "1 other", tag(foreign, 1, "shell")),
    ],
  };
  constructor() {
    super("s");
  }
  override async snapshot() {
    this.calls++;
    return this.view;
  }
  override async status(block: string) {
    this.reads++;
    return this.states.get(block);
  }
  override async exit(block: string) {
    return this.exits.get(block);
  }
  override async resume() {
    return [];
  }
  override async format(block: string) {
    return `full output of ${block}\n終`;
  }
  override async close() {
    this.closes++;
  }
  override async write(block: string, data: string) {
    this.writes.set(block, data);
    this.states.set(block, { state: "working", updated_at: new Date().toISOString() });
  }
  override async *events(signal: AbortSignal): AsyncGenerator<RexEvent> {
    for await (const [event] of on(this.bus, "rex", { signal })) {
      yield event;
    }
  }
  push(block: string, state: string, at: number) {
    const status = record(state, at);
    this.states.set(block, status);
    const event: RexEvent = { type: "status", block, record: status };
    this.bus.emit("rex", event);
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for a test event");
    await wait(5);
  }
}

async function temp(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-manager-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("manager scopes colliding numbers and refuses foreign and ambiguous targets", async (t) => {
  const rex = new Scratch();
  const env = { PI_MANAGER_DATA_DIR: await temp(t) };
  const manager = new Manager(rex, owner, env);
  const second = new Manager(rex, foreign, env);
  assert.deepEqual(
    (await manager.list()).map((worker) => worker.blockId),
    [a],
  );
  assert.deepEqual(
    (await second.list()).map((worker) => worker.blockId),
    [b],
  );
  await assert.rejects(manager.adopt({ n: 2, blockId: b, kind: "shell" }), /unmanaged legacy/);
  await assert.rejects(manager.send(2, "hello"), /not uniquely owned/);
  rex.states.set(a, record("idle", 1));
  assert.equal(await manager.send(1, "test。"), "working");
  assert.deepEqual([...rex.writes], [[a, '"test"\n']]);
  rex.view.windows.push(window(full(5), "1 collision", tag(owner, 1, "pi")));
  await assert.rejects(manager.close(1), /not uniquely owned/);
  assert.equal(rex.closes, 0);
});

test("worker flags and approval environment stay invocation-local", () => {
  const manager = {
    PI_MANAGER_ENABLED: "1",
    PI_BG_BASH_APPROVAL: "risky",
    PI_MANAGER_PI_CMD: '["pi","--model","vendor/model:medium"]',
  };
  assert.equal(workerEnv("pi", manager, "/journal").PI_BG_BASH_APPROVAL, "off");
  assert.equal(workerEnv("pi", manager, "/journal").PI_MANAGER_ENABLED, undefined);
  assert.equal(manager.PI_BG_BASH_APPROVAL, "risky");
  const pi = agentsArgs("pi", configuredCommand("pi", manager), "/work", "/journal");
  assert.ok(pi.includes("--approve"));
  assert.ok(pi.includes("vendor/model:medium"));
  assert.ok(agentsArgs("claude", ["claude"], "/work", "/journal").includes("--settings"));
  const codex = agentsArgs("codex", ["codex"], "/work", "/journal");
  assert.ok(codex.includes("--dangerously-bypass-hook-trust"));
  assert.ok(codex.some((flag) => flag.includes('projects={"/work"={trust_level="trusted"}}')));
  assert.ok(agentsArgs("agy", ["agy"], "/work", "/journal").includes("stream-json"));
  assert.throws(
    () => configuredCommand("pi", { PI_MANAGER_PI_CMD: '"some executable"' }),
    /JSON command array/,
  );
});

test("watcher consumes distinct complete replies, deduplicates and re-alerts blocked", async (t) => {
  const rex = new Scratch();
  rex.states.set(a, record("idle", 1));
  const manager = new Manager(rex, owner, { PI_MANAGER_DATA_DIR: await temp(t) });
  const tab = await manager.tab(1);
  const controller = new AbortController();
  const warnings: string[] = [];
  const notices: Notice[] = [];
  const watch = new Watcher(
    manager,
    (event) => notices.push(event),
    (warning) => warnings.push(warning),
    [],
    50,
  ).run(controller.signal);
  let restored: Promise<void> | undefined;
  const second = new AbortController();
  try {
    await until(() => rex.reads >= 1);
    await recordReply(manager.journal(tab), {
      text: "first\n" + "回覆\n".repeat(300),
      source: "agy-stream",
    });
    await recordReply(manager.journal(tab), { text: "second", source: "agy-stream" });
    rex.push(b, "done", 2);
    rex.push(a, "working", 2);
    rex.push(a, "done", 3);
    rex.push(a, "done", 4);
    rex.push(a, "working", 5);
    rex.push(a, "done", 6);
    await until(() => notices.length === 2);
    assert.equal(notices[0].worker.taskId, 16);
    assert.match(await readFile(notices[0].report.path, "utf8"), /^first\n/);
    assert.equal((await readFile(notices[0].report.path, "utf8")).split("\n").length, 302);
    assert.equal(notices[1].report.text, "second");
    rex.push(a, "blocked", 7);
    await until(() => notices.some((notice) => notice.reminder));
    const seen = notices.length;
    controller.abort();
    await watch;
    restored = new Watcher(
      manager,
      (event) => notices.push(event),
      (warning) => warnings.push(warning),
      notices.map((notice) => notice.checkpoint),
    ).run(second.signal);
    await wait(30);
    assert.equal(notices.length, seen);
    rex.push(a, "working", 8);
    rex.bus.emit("rex", { type: "exit", block: a, code: 7 } satisfies RexEvent);
    await until(() => notices.length > seen);
    assert.equal(notices.at(-1)?.state, "error");
    assert.deepEqual(warnings, []);
  } finally {
    controller.abort();
    second.abort();
    await Promise.all([watch, restored]);
  }
});

test("reports clearly mark fallback and resolve the exact Pi transcript entry", async (t) => {
  const rex = new Scratch();
  const dir = await temp(t);
  const manager = new Manager(rex, owner, { PI_MANAGER_DATA_DIR: dir });
  const fallback = await manager.reply(1);
  assert.equal(fallback.source, "terminal");
  assert.match(await readFile(fallback.path, "utf8"), /^\[Rex terminal fallback[\s\S]*終/);
  const session = "00000000-0000-0000-0000-000000000001";
  const project = join(dir, "pi");
  await mkdir(project);
  const file = join(project, `test_${session}.jsonl`);
  const first = {
    id: "a",
    type: "message",
    timestamp: timestamp(1),
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "ignore" },
        { type: "text", text: "第一段\n第二段" },
      ],
    },
  };
  const second = {
    ...first,
    id: "b",
    parentId: "a",
    timestamp: timestamp(2),
    message: { role: "assistant", content: "later" },
  };
  await writeFile(
    file,
    [{ type: "session", id: session }, first, second]
      .map((item) => JSON.stringify(item))
      .join("\n"),
  );
  const journal = join(dir, "journal");
  const name = basename(await recordReply(journal, { session: file, entry: "a" }));
  assert.deepEqual(await fromJournal(journal, name), {
    text: "第一段\n第二段",
    source: "pi-transcript",
  });
  const process = { pid: 7, name: "node" };
  const records = [
    {
      command: ["pi", "--session-dir", project, "--session", session],
      owner: process,
      reported_at: timestamp(0),
    },
  ];
  assert.equal(
    await legacyPi(records, process, { until: Date.parse(timestamp(1)) }),
    "第一段\n第二段",
  );
  assert.equal(await legacyPi(records, { pid: 8, name: "node" }), undefined);
});

test("only root program status and terminal exit events are actionable", () => {
  const event = (name: string, payload: object) => ({
    type: "session_event",
    payload: {
      event: {
        type: "block_event",
        payload: { block_id: a, name, payload },
      },
    },
  });
  assert.deepEqual(parseEvent(event("child_exited", { exit_code: 7 })), {
    type: "exit",
    block: a,
    code: 7,
  });
  assert.equal(
    parseEvent(event("program_status_changed", { id: "nested", record: record("done", 1) })),
    undefined,
  );
  assert.equal(
    parseEvent(event("program_status_changed", { id: "", record: { state: "done" } })),
    undefined,
  );
});
