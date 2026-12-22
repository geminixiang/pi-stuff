import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { Manager, Watcher, type Notice } from "../extensions/manager.ts";
import { piReply, recordReply } from "../extensions/replies.ts";
import { parseEvent, Rex, tag, type RexEvent, type Status, type View } from "../extensions/rex.ts";
import { agentsArgs, launchCommand } from "../extensions/worker.ts";

const full = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const owner = "manager";
const foreign = "project";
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
      window(full(8), "8 previous format", tag(full(1), 8, "shell")),
    ],
  };
  constructor() {
    super("s", "/nonexistent/rex");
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
  override async create(label: string, key: string) {
    const id = full(9);
    this.view.windows.push(window(id, label, key));
    return id;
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
  const agentDir = await temp(t);
  const manager = new Manager(rex, owner, agentDir);
  const second = new Manager(rex, foreign, agentDir);
  assert.deepEqual(
    (await manager.list()).map((worker) => worker.blockId),
    [a],
  );
  assert.deepEqual(
    (await second.list()).map((worker) => worker.blockId),
    [b],
  );
  await assert.rejects(manager.send(2, "hello"), /not uniquely owned/);
  rex.states.set(a, record("idle", 1));
  assert.equal(await manager.send(1, "test。"), "working");
  assert.deepEqual([...rex.writes], [[a, '"test"\n']]);
  rex.view.windows.push(window(full(5), "1 collision", tag(owner, 1, "pi")));
  await assert.rejects(manager.close(1), /not uniquely owned/);
  assert.equal(rex.closes, 0);
});

test("creation checks tab numbers already used anywhere in the worker session", async (t) => {
  const rex = new Scratch();
  rex.view.windows = [
    window(b, "renamed window", tag(foreign, 7, "shell")),
    window(a, "8 recovered", "shell"),
  ];
  const dir = await temp(t);
  const manager = new Manager(rex, owner, dir);
  const create = (n: number) => manager.create({ label: "new", cwd: dir, kind: "shell", n });
  await assert.rejects(create(7), /Tab 7 already exists/);
  await assert.rejects(create(8), /Tab 8 already exists/);
  rex.view.windows.push(
    window(full(1), "renamed", tag(foreign, 1, "pi")),
    window(full(2), "2 recovered", "shell"),
  );
  const created = await manager.create({ label: "new", cwd: dir, kind: "shell" });
  assert.equal(created.n, 9, "a gap below the highest current number must not be reused");
  assert.equal(created.blockId, full(9));
  assert.deepEqual(
    (await manager.list()).map(({ n }) => n),
    [9],
  );
  assert.deepEqual(
    (await new Manager(rex, foreign, dir).list()).map(({ n }) => n),
    [1, 7],
  );
});

test("send waits for the first status from a newly created worker", async (t) => {
  const rex = new Scratch();
  const dir = await temp(t);
  const manager = new Manager(rex, owner, dir);
  const worker = await manager.create({ label: "launching", cwd: dir, kind: "pi" });
  const sent = manager.send(worker.n, "work");
  await until(() => rex.reads >= 3);
  assert.equal(rex.writes.size, 0);
  await wait(1200);
  assert.equal(rex.writes.size, 0);
  rex.states.set(worker.blockId, record("idle", 1));
  assert.equal(await sent, "working");
  assert.deepEqual([...rex.writes], [[worker.blockId, "\x1b[200~work\x1b[201~\r"]]);
});

for (const [label, kind, old, text] of [
  ["matching fresh Pi entry", "pi", false, "work"],
  ["old identical Pi entry", "pi", true, "work"],
  ["different Pi entry", "pi", false, "work later"],
  ["non-Pi worker", "agy", false, "work"],
] as const) {
  test(`send with stale status: ${label}`, async (t) => {
    const dir = await temp(t);
    const process = { pid: 7, name: "node" };
    const session = "00000000-0000-0000-0000-000000000001";
    const rex = new Scratch();
    rex.view.windows = [window(a, "1 mine", tag(owner, 1, kind))];
    rex.states.set(a, { ...record("idle", 1), owner: process });
    const resume = t.mock.method(rex, "resume", async () => [
      {
        command: ["pi", "--session-dir", dir, "--session", session],
        owner: process,
        reported_at: timestamp(0),
      },
    ]);
    const write = t.mock.method(rex, "write", async () => {
      await wait(5);
      await writeFile(
        join(dir, `test_${session}.jsonl`),
        [
          { type: "session", id: session },
          {
            type: "message",
            id: "a",
            timestamp: old ? timestamp(1) : new Date().toISOString(),
            message: { role: "user", content: text },
          },
        ]
          .map((item) => JSON.stringify(item))
          .join("\n"),
      );
    });
    const sending = new Manager(rex, owner, dir).send(1, "work");
    if (kind === "pi" && !old && text === "work") assert.equal(await sending, "received");
    else await assert.rejects(sending, /Send not confirmed/);
    assert.equal(write.mock.callCount(), 1);
    if (kind !== "pi") assert.equal(resume.mock.callCount(), 0);
  });
}

test("send still refuses a worker that never reports its first status", async (t) => {
  const startup = new AbortController();
  const deadline = Promise.withResolvers<void>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 9000);
    deadline.resolve();
    return startup.signal;
  });
  const rex = new Scratch();
  const manager = new Manager(rex, owner, await temp(t));
  const sent = manager.send(1, "work");
  await deadline.promise;
  startup.abort();
  await assert.rejects(sent, /Worker is not accepting messages/);
  assert.equal(rex.writes.size, 0);
});

test("a reported blocked worker is not a worker that is still starting", async (t) => {
  const rex = new Scratch();
  const manager = new Manager(rex, owner, await temp(t));
  rex.states.set(a, record("blocked", 1));
  await assert.rejects(manager.send(1, "work"), /Worker is not accepting messages/);
  assert.equal(rex.reads, 1);
  assert.equal(rex.writes.size, 0);
});

test("Pi workers start plainly and other harness flags stay invocation-local", () => {
  assert.deepEqual(launchCommand("pi", "/work", "/agent"), ["pi", "--approve"]);
  assert.deepEqual(launchCommand("pi", "/work", "/agent", "provider/model"), [
    "pi",
    "--model",
    "provider/model",
    "--approve",
  ]);
  const claude = agentsArgs("claude", ["claude", "--model", "opus"], "/work", "/journal");
  assert.ok(claude.includes("opus"));
  assert.ok(agentsArgs("claude", ["claude"], "/work", "/journal").includes("--settings"));
  const codex = agentsArgs("codex", ["codex"], "/work", "/journal");
  assert.ok(codex.includes("--dangerously-bypass-hook-trust"));
  assert.ok(codex.some((flag) => flag.includes('projects={"/work"={trust_level="trusted"}}')));
  assert.ok(agentsArgs("agy", ["agy"], "/work", "/journal").includes("stream-json"));
});
test("watcher consumes distinct complete replies and reports blocked only once", async (t) => {
  const rex = new Scratch();
  rex.states.set(a, record("idle", 1));
  const manager = new Manager(rex, owner, await temp(t));
  const tab = await manager.tab(1);
  const controller = new AbortController();
  const warnings: string[] = [];
  const notices: Notice[] = [];
  const watch = new Watcher(
    manager,
    (event) => notices.push(event),
    (warning) => warnings.push(warning),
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
    assert.match(notices[0].reply.text, /^first\n/);
    assert.equal(notices[0].reply.text.split("\n").length, 302);
    assert.equal(notices[1].reply.text, "second");
    rex.push(a, "blocked", 7);
    await until(() => notices.length === 3);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.timers.tick(6 * 60_000);
    rex.push(a, "blocked", 7);
    await wait(50);
    t.mock.timers.reset();
    assert.deepEqual(
      notices.map((notice) => notice.state),
      ["done", "done", "blocked"],
    );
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
  const manager = new Manager(rex, owner, dir);
  const fallback = await manager.reply(1);
  assert.equal(fallback.source, "terminal");
  assert.match(fallback.text, /^\[Rex terminal fallback[\s\S]*終/);
  await assert.rejects(readdir(join(dir, "manager")), { code: "ENOENT" });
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
  const process = { pid: 7, name: "node" };
  const records = [
    {
      command: ["pi", "--session-dir", project, "--session", session],
      owner: process,
      reported_at: timestamp(0),
    },
  ];
  assert.equal(
    await piReply(records, process, { until: Date.parse(timestamp(1)) }),
    "第一段\n第二段",
  );
  assert.equal(await piReply(records, { pid: 8, name: "node" }), undefined);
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

test("a headless harness child does not inherit the worker block's Rex variables", async (t) => {
  const dir = await temp(t);
  const fake = join(dir, "claude");
  const seen = join(dir, "env.json");
  await writeFile(
    fake,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env).filter((key) => key.startsWith("REX_"))));
process.stdin.once("data", () => process.stdout.write(JSON.stringify({ type: "result", result: "ok" }) + "\\n"));
`,
    { mode: 0o700 },
  );
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("../extensions/worker.ts", import.meta.url)),
      "run",
      "claude",
      dir,
      dir,
      fake,
    ],
    {
      cwd: dir,
      env: { ...process.env, REX_BLOCK: full(9), REX_SERVER: "unix:///nowhere" },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  child.stdin.write('"hi"\n');
  const output: Buffer[] = [];
  child.stdout.on("data", (part: Buffer) => output.push(part));
  await until(() => Buffer.concat(output).toString().includes("state=done"));
  child.kill();
  assert.deepEqual(JSON.parse(await readFile(seen, "utf8")), []);
});
