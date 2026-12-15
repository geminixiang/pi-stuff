import assert from "node:assert/strict";
import { interruptRegistry } from "./registry-fault.ts";
import { execFileSync, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { endpoint } from "@geminixiang/pi-eventloop/ipc";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "bgstate-"));
const received = new Map();
let posts = 0;
const socket = endpoint().socketPath;
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
let mode: "normal" | "drop" | "hang" = "normal";
const hung: ServerResponse[] = [];
const server = createServer(async (request, response) => {
  if (mode === "hang") return void hung.push(response);
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  posts++;
  const key = JSON.stringify([event.source, event.id]);
  const duplicate = received.has(key);
  if (!duplicate) received.set(key, event);
  if (mode === "drop") request.socket.destroy();
  else response.writeHead(duplicate ? 200 : 201).end();
});
await new Promise<void>((resolve) => server.listen(socket, resolve));
const { createBgBash } = await import("../extensions/index.ts");
after(() => {
  server.closeAllConnections();
  server.close();
});

async function listening(on: boolean) {
  if (on === server.listening) return;
  if (on) return new Promise<void>((resolve) => server.listen(socket, resolve));
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

beforeEach(async () => {
  mode = "normal";
  received.clear();
  posts = 0;
  await listening(true);
});

const stored = () => [...received.values()];

type Sent = { msg: { content: string }; opts: { triggerTurn?: boolean } };

function harness(stateDir: string, session = "main-session") {
  const hooks: Record<string, (...args: unknown[]) => unknown> = {};
  const tools: Record<string, { execute: (...args: unknown[]) => Promise<unknown> }> = {};
  const sent: Sent[] = [];
  const events = new EventEmitter();
  const pi = {
    events,
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      const prior = hooks[name];
      hooks[name] = (...args) => {
        prior?.(...args);
        return handler(...args);
      };
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) =>
      (tools[tool.name] = tool),
    registerCommand() {},
    sendMessage: (msg: Sent["msg"], opts: Sent["opts"]) => sent.push({ msg, opts }),
    registerMessageRenderer() {},
  };
  const ctx = {
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => session },
    isIdle: () => true,
    ui: { setStatus() {}, notify() {} },
  };
  createBgBash({ tickMs: 50, batchMs: 50, stateDir })(pi as never);
  return {
    sent,
    role: (name?: string) => events.emit("pi-stuff:role", { role: name ? "manager" : undefined, name }),
    start: async (name?: string) => {
      await hooks.session_start({}, ctx);
      events.emit("pi-stuff:role", { role: name ? "manager" : undefined, name });
    },
    stop: (reason = "quit") => hooks.session_shutdown({ reason }, ctx),
    list: () => tools.bash_bg_output.execute("list", { all: true }, undefined, undefined, ctx),
    run: (params: object) => tools.bash_bg.execute("call", params, undefined, undefined, ctx),
  };
}

const outbox = (stateDir: string) =>
  JSON.parse(readFileSync(join(stateDir, "jobs.json"), "utf8")).jobs.flatMap(
    (job: { outbox?: unknown[] }) => job.outbox ?? [],
  );

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const failure of ["finished", "matched", "ack"]) {
  test("registry retry after " + failure + " write failure", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
    let blocked = true;
    const hits = interruptRegistry(t, dir, ([j]) => blocked && (failure === "ack"
      ? stored().length > 0 && !j.outbox?.length
      : j.outbox?.some((item: any) => item.report?.type === "bg-bash.job." + failure)));
    const x = harness(dir);
    await x.start("alpha");
    const command = failure === "matched" ? "echo EVENT; sleep 2" : "true";
    await x.run({ command, notify_on: failure === "matched" ? "EVENT" : undefined, awaited: true });
    await until(() => hits() > 0);
    if (failure !== "ack") assert.equal(stored().length, 0);
    blocked = false;
    if (failure === "matched") {
      await until(() => stored().some(e => e.type === "bg-bash.job.matched"), 1400);
      assert.ok(!existsSync(join(dir, "logs", "bg1.log.exit")));
    }
    await until(() => stored().length === (failure === "matched" ? 2 : 1) && outbox(dir).length === 0);
    await x.stop();
  });
}

for (const reopen of [false, true]) {
  test("manager off routes an awaited completion only to the local session, reopen=" + reopen, async () => {
    const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
    const release = join(dir, "release");
    let worker = harness(dir);
    await worker.start("alpha");
    try {
      await worker.run({ command: 'while ! test -f "' + release + '"; do sleep 0.02; done', awaited: true, timeout: 10 });
      worker.role();
      if (reopen) await worker.stop("reload");
      writeFileSync(release, "");
      if (reopen) {
        await until(() => existsSync(join(dir, "logs", "bg1.log.exit")));
        worker = harness(dir);
        await worker.start();
      }
      await until(() => stored().length > 0 || worker.sent.length > 0);
      assert.equal(stored().length, 0);
      assert.equal(worker.sent.length, 1);
      assert.equal(worker.sent[0].opts.triggerTurn, true);
      assert.equal(outbox(dir).length, 0);
    } finally {
      writeFileSync(release, "");
      await worker.stop();
    }
  });
}

test("reload rebuilds an uncommitted completion from the persisted launch and exit receipt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  let blocked = true;
  const hits = interruptRegistry(t, dir, ([job]) => blocked && job.state === "exited");
  const first = harness(dir);
  await first.start("alpha");
  await first.run({ command: "true", awaited: true });
  await until(() => hits() > 0);
  assert.equal(stored().length, 0);
  await assert.rejects(Promise.resolve(first.stop("reload")), /simulated registry fault/);
  blocked = false;
  const second = harness(dir);
  await second.start();
  await until(() => outbox(dir).length === 0 && stored().length === 1);
  assert.equal(stored()[0].owner, "alpha");
  assert.equal(stored()[0].type, "bg-bash.job.finished");
  await second.stop();
});

for (const ending of ["quit", "crash", "lost"]) {
  test("a new process reconciles an awaited completion after a locked owner exits: " + ending, async t => {
    const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
    const former = fork(new URL("./exiting-owner.ts", import.meta.url), [dir]);
    t.after(() => former.kill());
    await once(former, "message");
    const holder = fork(new URL("./held-registry.ts", import.meta.url), [dir, ending === "quit" ? "7900" : "1700"]);
    t.after(() => holder.kill());
    const released = once(holder, "exit");
    await once(holder, "message");
    writeFileSync(join(dir, "release"), "");
    const record = () => JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")).jobs[0];
    const receipt = record().logPath + ".exit";
    await until(() => existsSync(receipt));
    await until(() => { try { process.kill(record().pid, 0); return false; } catch { return true; } });
    assert.equal(record().state, "running");
    const gone = once(former, "exit");
    if (ending === "quit") former.send("quit"); else former.kill("SIGKILL");
    const [status] = await gone;
    if (ending === "lost") unlinkSync(receipt);
    const outsider = harness(dir, "other");
    await outsider.start();
    await outsider.stop();
    assert.equal(record().owner, former.pid);
    assert.equal(posts, 0);
    const next = harness(dir);
    await next.start("alpha");
    await released;
    await until(() => stored().length === 1 && outbox(dir).length === 0);
    const job = record();
    assert.equal(job.state, ending === "lost" ? "killed" : "exited");
    if (ending === "lost") assert.equal(job.signal, "lost (no exit code)"); else assert.equal(job.exitCode, 7);
    if (ending === "quit") assert.equal(status, 0);
    assert.equal(stored()[0].type, "bg-bash.job.finished");
    assert.equal(stored()[0].owner, "alpha");
    await next.stop("reload");
    const third = harness(dir);
    await third.start("alpha");
    await third.stop();
    assert.equal(stored().length, 1);
    assert.equal(posts, 1);
  });
}

test("another process pruning after retention preserves an unconfirmed report and log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  mode = "hang";
  const first = harness(dir);
  await first.start("alpha");
  await first.run({ command: "true", awaited: true });
  await until(() => hung.length > 0 && outbox(dir).length === 1);
  const [entry] = outbox(dir);
  const clock = Date.now;
  try {
    Date.now = () => clock() + 2 * 24 * 3600_000;
    assert.match(JSON.stringify(await first.list()), /bg1 /);
  } finally { Date.now = clock; }
  execFileSync(process.execPath, [fileURLToPath(new URL("./retention-reader.ts", import.meta.url)), dir]);
  assert.deepEqual(outbox(dir), [entry]);
  assert.ok(existsSync(join(dir, "logs", "bg1.log")));
  await first.stop();
  server.closeAllConnections();
  hung.length = 0;
  mode = "normal";
  const second = harness(dir);
  await second.start();
  await until(() => outbox(dir).length === 0 && stored().length === 1);
  assert.equal(stored()[0].id, entry.report.id);
  await second.stop();
});

test("in manager mode a completion goes to mgrd with the manager as owner, not to the session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  const x = harness(dir);
  await x.start("alpha");
  await x.run({ command: "echo 'EVENT one'; sleep 0.2", notify_on: "^EVENT", awaited: true });
  await until(() => stored().length === 2 && outbox(dir).length === 0);
  const [match, finished] = stored();
  assert.equal(match.type, "bg-bash.job.matched");
  assert.equal(finished.type, "bg-bash.job.finished");
  assert.deepEqual(
    [finished.source, finished.owner, finished.subject],
    ["bg-bash", "alpha", "job/alpha/bg1"],
  );
  assert.equal(x.sent.length, 0);
  await x.stop();
});

test("a completion mgrd stored without answering is confirmed with the same id, never also sent to the session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  mode = "drop";
  const first = harness(dir);
  await first.start("alpha");
  await first.run({ command: "true", awaited: true });
  await until(() => stored().length === 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(outbox(dir).length, 1);
  assert.equal(first.sent.length, 0);
  await first.stop();
  mode = "normal";
  const second = harness(dir);
  await second.start("alpha");
  await until(() => outbox(dir).length === 0);
  assert.equal(stored().length, 1);
  assert.deepEqual([first.sent.length, second.sent.length], [0, 0]);
  await second.stop();
});

test("a completion still unconfirmed when the session ends is delivered by the next session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  mode = "hang";
  const first = harness(dir);
  await first.start("alpha");
  await first.run({ command: "true", awaited: true });
  await until(() => hung.length === 1);
  await first.stop();
  server.closeAllConnections();
  hung.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(outbox(dir).length, 1);
  assert.equal(first.sent.length, 0);
  mode = "normal";
  const second = harness(dir);
  await second.start();
  await until(() => outbox(dir).length === 0);
  assert.equal(stored().length, 1);
  assert.equal(second.sent.length, 0);
  await second.stop();
});

test("when mgrd is not running, an awaited completion still wakes the session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bgstate-"));
  await listening(false);
  const x = harness(dir);
  await x.start("alpha");
  await x.run({ command: "true", awaited: true });
  await until(() => x.sent.length === 1);
  assert.equal(x.sent[0].opts.triggerTurn, true);
  assert.equal(outbox(dir).length, 0);
  assert.deepEqual(stored(), []);
  await x.stop();
});
