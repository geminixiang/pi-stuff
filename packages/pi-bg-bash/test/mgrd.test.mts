import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { createIngress } from "../../mgrd/src/ingress.ts";
import { openStore } from "../../mgrd/src/store.ts";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "bgstate-"));
const store = openStore(":memory:");
const ingress = createIngress(store);
let mode: "normal" | "drop" | "hang" = "normal";
const hung: ServerResponse[] = [];
const server = createServer(async (request, response) => {
  if (mode === "normal") return void ingress.emit("request", request, response);
  if (mode === "hang") return void hung.push(response);
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  store.add(Buffer.concat(chunks).toString("utf8"));
  request.socket.destroy();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address === "object");
const port = address.port;
let redirected = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!result.url.endsWith("/mgrd/src/port.ts")) return result;
    redirected++;
    return { url: `data:text/javascript,export const port = ${port};`, shortCircuit: true };
  },
});
const { createBgBash } = await import("../extensions/index.ts");
assert.ok(redirected > 0, "the test mgrd port hook did not apply");
after(() => {
  server.closeAllConnections();
  server.close();
  store.close();
});

async function listening(on: boolean) {
  if (on === server.listening) return;
  if (on) return new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

beforeEach(async () => {
  mode = "normal";
  store.db.exec("DELETE FROM events");
  await listening(true);
});

const stored = () =>
  store.db
    .prepare("SELECT event FROM events ORDER BY seq")
    .all()
    .map(({ event }) => JSON.parse(String(event)));

type Sent = { msg: { content: string }; opts: { triggerTurn?: boolean } };

function harness(stateDir: string) {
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
    sessionManager: { getSessionId: () => "main-session" },
    isIdle: () => true,
    ui: { setStatus() {}, notify() {} },
  };
  createBgBash({ tickMs: 50, batchMs: 50, stateDir })(pi as never);
  return {
    sent,
    start: async (name?: string) => {
      await hooks.session_start({}, ctx);
      events.emit("pi-stuff:role", { role: name ? "manager" : undefined, name });
    },
    stop: () => hooks.session_shutdown({ reason: "quit" }, ctx),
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
