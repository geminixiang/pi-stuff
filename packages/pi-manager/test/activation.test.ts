import {
  SessionManager,
  type ExtensionAPI,
  type SessionShutdownEvent,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as proxy } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { startStore } from "./foreground.ts";
import { endpoint } from "@geminixiang/pi-eventloop/ipc";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { ModelRequests, watchWorkerModel } from "../extensions/model.ts";
import { Rex, tag, type View } from "../extensions/rex.ts";
import type { Host } from "../extensions/service.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-manager-rename-"));
const originalProfile = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
const socket = endpoint().socketPath;
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
const backend = await startStore(dir);
const db = new DatabaseSync(join(dir, "state.db"));
const store = {
  db,
  rules(name: string) {
    const row = db.prepare("SELECT rules FROM subscription WHERE name=?").get(name);
    return row && JSON.parse(String(row.rules));
  },
  workerModel(name: string) {
    return db.prepare("SELECT pi_worker_model FROM subscription WHERE name=?").get(name)
      ?.pi_worker_model;
  },
  setRules(name: string, rules: unknown) {
    db.prepare(
      "INSERT INTO subscription(name,rules,cursor) VALUES(?,?,coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0)) ON CONFLICT(name) DO UPDATE SET rules=excluded.rules",
    ).run(name, JSON.stringify(rules));
  },
};
const failing = new Map<string, number>();
const reportsInFlight = new Set<Promise<void>>();
const server = createServer((req, res) => {
  const status = failing.get(req.url ?? "");
  if (status) {
    res.writeHead(status).end();
    return;
  }
  const report = req.method === "POST" && req.url === "/events";
  const done = report ? Promise.withResolvers<void>() : undefined;
  if (done) {
    reportsInFlight.add(done.promise);
    void done.promise.then(() => reportsInFlight.delete(done.promise));
  }
  const upstream = proxy(
    new URL(req.url!, backend.origin),
    { method: req.method, headers: req.headers },
    (r) => {
      r.once("close", () => done?.resolve());
      if (res.destroyed) r.resume();
      else {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      }
    },
  );
  upstream.on("error", () => {
    done?.resolve();
    res.destroy();
  });
  req.once("aborted", () => upstream.destroy());
  if (!report) res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});
const listen = () => new Promise<void>((r) => server.listen(socket, r));
await listen();
const { default: activate } = await import("../extensions/index.ts");
const files = {
  view: join(dir, "view.json"),
  log: join(dir, "calls.log"),
  refuse: join(dir, "refuse"),
  sessions: join(dir, "sessions.json"),
  inspect: join(dir, "inspect.json"),
  status: join(dir, "status.json"),
  event: join(dir, "event.json"),
  drop: join(dir, "drop"),
  resume: join(dir, "resume.json"),
  launch: join(dir, "launch.json"),
};
const atomicWrite = (file: string, content: string) => {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
};

writeFileSync(
  join(dir, "rex"),
  `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const log = () => appendFileSync(${JSON.stringify(files.log)}, JSON.stringify(args) + "\\n");
const refused = existsSync(${JSON.stringify(files.refuse)}) ? readFileSync(${JSON.stringify(files.refuse)}, "utf8") : "";
if (args.includes("session.view")) {
  log();
  if (refused === "view") { process.stderr.write("Rex is not running"); process.exit(1); }
  const own = ${JSON.stringify(dir)} + "/view-" + args[args.indexOf("-s") + 1] + ".json";
  process.stdout.write(readFileSync(existsSync(own) ? own : ${JSON.stringify(files.view)}));
} else if (args.includes("session.new_window")) {
  log();
  writeFileSync(${JSON.stringify(files.launch)}, readFileSync(0));
  process.stdout.write(JSON.stringify({ block_ids: ["block:00000000-0000-0000-0000-000000000099"] }));
} else if (args.includes("ls")) {
  log();
  if (refused === "ls") { process.stdout.write("not json"); process.exit(0); }
  process.stdout.write(readFileSync(${JSON.stringify(files.sessions)}));
} else if (args.includes("inspect")) {
  log();
  process.stdout.write(readFileSync(${JSON.stringify(files.inspect)}));
} else if (existsSync(${JSON.stringify(files.drop)}) && args.includes("events")) {
  log();
  process.exit(0);
} else if (existsSync(${JSON.stringify(files.status)}) && args.includes("events")) {
  log();
  let sent = false;
  setInterval(() => {
    if (sent || !existsSync(${JSON.stringify(files.event)})) return;
    sent = true;
    process.stdout.write(readFileSync(${JSON.stringify(files.event)}, "utf8") + "\\n");
  }, 20);
} else if (existsSync(${JSON.stringify(files.status)}) && args.includes("program_status")) {
  process.stdout.write(JSON.stringify({ records: [JSON.parse(readFileSync(${JSON.stringify(files.status)}, "utf8"))] }));
  log();
} else if (args.includes("program_resume_records")) {
  log();
  const resume = ${JSON.stringify(files.resume)};
  process.stdout.write(existsSync(resume) ? readFileSync(resume) : JSON.stringify({ records: [] }));
} else if (args.includes("format")) {
  log();
  process.stdout.write(JSON.stringify({ content: "worker output" }));
} else if (args.includes("rename") && refused && refused === args.at(-2)) {
  log();
  process.stderr.write("block not found");
  process.exit(1);
} else {
  log();
}
`,
);
chmodSync(join(dir, "rex"), 0o755);
writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');

const saved = {
  path: process.env.PATH,
  block: process.env.REX_BLOCK,
  agentDir: originalProfile,
};
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PATH = `${dir}:${dirname(process.execPath)}`;
delete process.env.REX_BLOCK;
after(async () => {
  process.env.PATH = saved.path;
  if (saved.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = saved.agentDir;
  if (saved.block !== undefined) process.env.REX_BLOCK = saved.block;
  server.close();
  db.close();
  await backend.close();
  rmSync(dir, { recursive: true, force: true });
});

const block = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const labels = [tag("alpha", 1, "pi", 5), tag("other", 2, "shell"), tag("alpha", 3, "codex")];

const sessions = new Set<() => Promise<void>>();

beforeEach(async () => {
  await Promise.all([...sessions].map((stop) => stop()));
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await Promise.all(reportsInFlight);
  rmSync(join(dir, "pi-manager", "checkpoints"), { recursive: true, force: true });
  store.db.exec("DELETE FROM turns; DELETE FROM classified; DELETE FROM subscription");
  store.setRules("alpha", [{ level: "general", filter: { prefix: { source: "" } } }]);
  writeFileSync(
    files.view,
    JSON.stringify({
      session_id: "worker",
      revision: 1,
      windows: labels.map((label, i) => ({
        window_id: `window-${i}`,
        label: `${i + 1} task`,
        layers: [
          {
            blocks: [{ block_id: block(i + 1), label, creator_name: "com.superlogical.terminal" }],
          },
        ],
      })),
    }),
  );
  writeFileSync(files.log, "");
  rmSync(files.refuse, { force: true });
  rmSync(files.status, { force: true });
  rmSync(files.event, { force: true });
  rmSync(files.drop, { force: true });
  rmSync(files.resume, { force: true });
  rmSync(files.launch, { force: true });
  rmSync(join(dir, "pi-manager", "model-requests"), { force: true, recursive: true });
  rmSync(join(dir, "view-manager.json"), { force: true });
  writeFileSync(files.sessions, JSON.stringify({ sessions: [{ session_id: "worker" }] }));
  await listen();
});

const renames = () =>
  readFileSync(files.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line): string[] => JSON.parse(line))
    .filter((args) => args.includes("rename"));

type Entry = { type: "custom"; customType: string; data: unknown };

const commands: string[][] = [];
const service = { starts: false, installs: 0, refuse: 0 };
const host: Host = {
  platform: "linux",
  async run(file, args) {
    if (file === "go") {
      writeFileSync(args[args.indexOf("-o") + 1], "fake executable");
      return "";
    }
    commands.push([file, ...args]);
    if (args[0] === "service" && args[1] === "enable" && args[2] === "daemon") {
      service.installs++;
      if (service.refuse > 0) {
        service.refuse--;
        throw Error("systemctl --user enable failed: no user bus");
      }
      if (!service.starts) throw Error("service enable unavailable in test");
      if (!server.listening) await listen();
      return "Enabled the daemon. Health check passed.";
    }
    throw Error("unexpected command");
  },
};

function harness(sessionFile?: string, appendError?: Error, extension: typeof activate = activate) {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const flags: string[] = [];
  const tools: string[] = [];
  type Execute = (
    id: string,
    args: unknown,
    signal: undefined,
    update: undefined,
    context: unknown,
  ) => Promise<unknown>;
  const executors = new Map<string, Execute>();
  let activeTools = ["bash"];
  const roles: unknown[] = [];
  const names: unknown[] = [];
  const messages: string[] = [];
  const statuses: (string | undefined)[] = [];
  const terminalTitles: string[] = [];
  let sessionName: string | undefined;
  let entries: Entry[] = [];
  const ctx = {
    hasUI: false,
    cwd: dir,
    isIdle: () => true,
    hasPendingMessages: () => false,
    modelRegistry: {
      find: (provider: string, id: string) =>
        (provider === "lab" && id === "model:batch") || (provider === "openai" && id === "gpt-4o")
          ? { provider, id }
          : undefined,
      getApiKeyAndHeaders: async () => ({ ok: true }),
      hasConfiguredAuth: ({ provider }: { provider: string }) => provider === "lab",
    },
    sessionManager: {
      getEntries: () => entries,
      getSessionFile: () => sessionFile,
      getCwd: () => dir,
      getSessionName: () => sessionName,
    },
    ui: {
      select: async (_title: string, _options: string[]): Promise<string | undefined> => undefined,
      notify: (message: string) => messages.push(message),
      setTitle: (title: string) => terminalTitles.push(title),
      setStatus: (key: string, text: string | undefined) => {
        assert.equal(key, "manager");
        statuses.push(text);
      },
    },
  };
  let command!: (args: string, context: typeof ctx) => Promise<void>;
  events.on("pi-stuff:role", ({ role, name }) => {
    roles.push(role);
    names.push(name);
  });
  extension(
    {
      events,
      on: hooks.on.bind(hooks),
      registerFlag: (name: string) => flags.push(name),
      getFlag: () => undefined,
      registerTool: ({ name, execute }: { name: string; execute: Execute }) => {
        tools.push(name);
        executors.set(name, execute);
      },
      registerCommand(name: string, spec: { handler: typeof command }) {
        assert.equal(name, "manager");
        command = spec.handler;
      },
      appendEntry: (customType: string, data: unknown) => {
        if (appendError) throw appendError;
        entries.push({ type: "custom", customType, data });
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
    } as unknown as ExtensionAPI,
    host,
  );
  const promptGuidelines: string[] = [];
  const stop = async (event: Omit<SessionShutdownEvent, "type"> = { reason: "quit" }) => {
    sessions.delete(stop);
    for (const handler of hooks.listeners("session_shutdown"))
      await handler({ type: "session_shutdown", ...event }, ctx);
  };
  return {
    events,
    flags,
    roles,
    names,
    tools,
    activeTools: () => activeTools,
    messages,
    statuses,
    terminalTitles,
    discover: () =>
      hooks.emit(
        "resources_discover",
        { type: "resources_discover", reason: "reload", cwd: dir },
        ctx,
      ),
    renameSession(value: string) {
      sessionName = value;
      hooks.emit("session_info_changed", { type: "session_info_changed", name: value }, ctx);
    },
    entries: () => entries,
    choose(pick: (options: string[]) => string | undefined) {
      const titles: string[] = [];
      ctx.hasUI = true;
      ctx.ui.select = async (title, options) => {
        titles.push(title);
        return pick(options);
      };
      return titles;
    },
    run: (args: string) => command(args, ctx),
    tool: (name: string, args: unknown) =>
      executors.get(name)!("test", args, undefined, undefined, ctx),
    stop,
    start: async (
      state: Entry[] = entries,
      event: Omit<SessionStartEvent, "type"> = { reason: "startup" },
    ) => {
      entries = state;
      sessions.add(stop);
      for (const handler of hooks.listeners("session_start"))
        await handler({ type: "session_start", ...event }, ctx);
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
  await assert.rejects(app.run("on"), /Use \/manager \[on <name>/);
  assert.deepEqual(app.entries(), []);
  assert.deepEqual(app.roles, [undefined]);
  assert.deepEqual(app.tools, []);
  assert.deepEqual(app.activeTools(), ["bash"]);
  await app.run("on alpha");
  await app.run("on");
  assert.equal(app.entries().length, 1);
  assert.deepEqual(app.roles, [undefined, "manager", "manager"]);
  assert.deepEqual(app.names, [undefined, "alpha", "alpha"]);
  assert.deepEqual(app.tools, ["manager_list", "manager_send"]);
  assert.deepEqual(app.activeTools(), ["bash", "manager_list", "manager_send"]);
  const resumed = harness();
  await resumed.start(app.entries());
  await resumed.run("");
  assert.match(resumed.messages.at(-1)!, /Manager is on/);
  await resumed.run("off");
  assert.deepEqual(resumed.roles, ["manager", undefined]);
  assert.deepEqual(resumed.activeTools(), ["bash"]);
  const disabled = resumed.entries();
  await resumed.stop({ reason: "new" });
  await resumed.start([], { reason: "new" });
  assert.deepEqual(resumed.activeTools(), ["bash"]);
  await app.start(disabled);
  await app.run("");
  assert.match(app.messages.at(-1)!, /Manager is off/);
  assert.deepEqual(app.activeTools(), ["bash"]);
  await app.start([]);
  assert.deepEqual(app.entries(), []);
  assert.equal(app.roles.at(-1), undefined);
  await assert.rejects(app.run("invalid"), /Use \/manager/);
});

const enabled = (data: unknown): Entry => ({
  type: "custom",
  customType: "pi-manager-enabled",
  data,
});

test("manager transfers through consecutive unflushed sessions and only resumes into unmarked targets", async () => {
  const sessions = join(dir, "unflushed");
  mkdirSync(sessions, { recursive: true });
  const fresh = () => SessionManager.create(dir, sessions).getSessionFile()!;
  const reloaded = new URL("../extensions/index.ts", import.meta.url);
  reloaded.searchParams.set("runtime", "replacement");
  const { default: replacement } = (await import(reloaded.href)) as { default: typeof activate };
  let previousSessionFile = fresh();
  let previous = harness(previousSessionFile);
  await previous.start([]);
  await previous.run("on alpha");
  for (const [reason, target, expected, appended] of [
    ["new", [], "alpha", [enabled("alpha")]],
    ["reload", [], "alpha", [enabled("alpha")]],
    ["new", [], "alpha", [enabled("alpha")]],
    ["fork", [enabled("stale")], "alpha", [enabled("alpha")]],
    ["resume", [], "alpha", [enabled("alpha")]],
    ["resume", [enabled("beta")], "beta", []],
    ["resume", [enabled(false)], undefined, []],
    ["fork", [enabled("stale")], undefined, [enabled(false)]],
  ] as const) {
    assert.equal(existsSync(previousSessionFile), false);
    const targetSessionFile = reason === "reload" ? previousSessionFile : fresh();
    const next = harness(targetSessionFile, undefined, replacement);
    await previous.stop({ reason, targetSessionFile });
    await next.start([...target], { reason, previousSessionFile });
    assert.deepEqual(next.names, [expected], reason);
    assert.deepEqual(next.entries(), [...target, ...appended], reason);
    assert.equal(next.statuses.at(-1), expected ? `manager: ${expected}` : undefined, reason);
    previous = next;
    previousSessionFile = targetSessionFile;
  }
  await previous.stop();
  const blank = harness(fresh());
  await blank.start([]);
  assert.deepEqual(blank.names, [undefined]);
  const legacy = harness(fresh());
  await legacy.start([enabled(true)], { reason: "reload" });
  assert.deepEqual(legacy.names, [undefined]);
});

test("automatic restoration warns if another pane holds the owner", async () => {
  managerPanes([[51, "beta"]]);
  for (const reason of ["startup", "resume"] as const) {
    const app = harness();
    await app.start([enabled("beta")], { reason });
    assert.ok(
      app.messages.some((msg) => msg.startsWith("Another pane already has manager beta on.")),
    );
    await app.stop();
  }
});

test("a target write failure is reported without dropping the live manager", async () => {
  const previousSessionFile = join(dir, "source-not-written.jsonl");
  const targetSessionFile = join(dir, "target-not-written.jsonl");
  const previous = harness(previousSessionFile);
  await previous.start([enabled("alpha")]);
  await previous.stop({ reason: "new", targetSessionFile });
  const next = harness(
    targetSessionFile,
    Object.assign(new Error("disk unavailable"), { code: "ENOENT" }),
  );
  await next.start([], { reason: "new", previousSessionFile });
  assert.deepEqual(next.names, ["alpha"]);
  assert.ok(
    next.messages.some((msg) =>
      /could not save manager alpha in this session: disk unavailable/i.test(msg),
    ),
  );
  await next.stop();
});

test("a name persists on resume and can change in place", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  const app = harness();
  await app.start([{ type: "custom", customType: "pi-manager-enabled", data: "manager" }]);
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
  assert.deepEqual(resumed.names, ["project-2", "project-2"]);
  assert.equal(resumed.entries().at(-1)?.data, "project-2");
});

test("no launch role exists: every session is an ordinary agent until /manager on", async () => {
  const plain = harness();
  await plain.start([]);
  assert.deepEqual(plain.flags, []);
  assert.deepEqual(plain.roles, [undefined]);
  assert.deepEqual(plain.guidelines(), []);
});

const reported = (source: string) =>
  store.db
    .prepare("SELECT event FROM events WHERE source = ? ORDER BY seq")
    .all(source)
    .map(({ event }) => {
      assert.equal(typeof event, "string");
      const parsed: unknown = JSON.parse(String(event));
      assert.ok(parsed && typeof parsed === "object");
      return new Map(Object.entries(parsed));
    });

async function eventually(check: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for mgrd");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("Pi's authentication gate preserves a valid default and rejects unauthenticated launches", async (t) => {
  process.env.REX_BLOCK = block(50);
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  atomicWrite(
    files.status,
    JSON.stringify({ state: "idle", updated_at: new Date().toISOString() }),
  );
  await app.start([]);
  await app.run("on alpha");
  await app.run("model lab/model:batch:high");
  assert.equal(store.workerModel("alpha"), "lab/model:batch:high");
  assert.match(app.messages.at(-1)!, /"application": "not applied"/);
  const box = new ModelRequests(dir, block(1));
  const request = box.request();
  assert.equal(request?.model, "lab/model:batch:high");
  assert.equal(box.result(), undefined);
  assert.equal(
    calls().filter((args) => args.includes("write") || args.includes("send-key")).length,
    0,
  );
  await assert.rejects(app.run("model lab/mistyped"), /Unknown/);
  await assert.rejects(app.run("model openai/gpt-4o"), /authentication/);
  assert.equal(store.workerModel("alpha"), "lab/model:batch:high");
  assert.deepEqual(box.request(), request);
  const worker = { label: "test worker", cwd: dir, kind: "pi" };
  await assert.rejects(
    app.tool("worker_new", { ...worker, model: "openai/gpt-4o" }),
    /authentication/,
  );
  assert.equal(calls().filter((args) => args.includes("session.new_window")).length, 0);
  const opened = (await app.tool("worker_new", worker)) as { details: { n: number } };
  assert.equal(opened.details.n, 4);
  assert.equal(calls().filter((args) => args.includes("session.new_window")).length, 1);
  assert.deepEqual(JSON.parse(readFileSync(files.launch, "utf8")).layout.block.options.command, [
    "pi",
    "--model",
    "lab/model:batch:high",
    "--approve",
  ]);
});

test("worker_model changes only the owned Pi worker, with an optional shared manager default", async (t) => {
  process.env.REX_BLOCK = block(50);
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  const view = JSON.parse(readFileSync(files.view, "utf8"));
  view.windows[1].layers[0].blocks[0].label = tag("other", 2, "pi");
  const sibling = structuredClone(view.windows[0]);
  sibling.window_id = "window-4";
  sibling.layers[0].blocks[0].block_id = block(4);
  sibling.layers[0].blocks[0].label = tag("alpha", 4, "pi");
  view.windows.push(sibling);
  atomicWrite(files.view, JSON.stringify(view));
  await app.start([]);
  await app.run("on alpha");
  const box = new ModelRequests(dir, block(1));
  const target = { n: 1, model: "lab/model:batch:high" };
  const change = async (args: typeof target & { default?: boolean }) => {
    const response = (await app.tool("worker_model", args)) as {
      details: {
        application: string;
        defaultUpdated: boolean;
        reason?: string;
        result?: { error?: string };
      };
    };
    return response.details;
  };
  const silent = await change({ ...target, default: true });
  assert.equal(silent.application, "unconfirmed");
  assert.equal(silent.defaultUpdated, false);
  assert.equal(store.workerModel("alpha"), null);
  assert.match(silent.reason!, /may not have loaded/);
  const original = box.request();
  assert.equal(original?.model, target.model);
  for (const [args, reason] of [
    [{ ...target, n: 2 }, /not uniquely owned/],
    [{ ...target, n: 3 }, /Only Pi workers/],
    [{ ...target, model: "lab/typo" }, /Unknown/],
    [{ ...target, model: "openai/gpt-4o" }, /authentication/],
  ] as const)
    await assert.rejects(change({ ...args, default: true }), reason);
  assert.deepEqual(box.request(), original);
  assert.equal(store.workerModel("alpha"), null);
  for (const n of [2, 3]) assert.equal(new ModelRequests(dir, block(n)).request(), undefined);

  let idle = false;
  let owner = "alpha";
  let applications = 0;
  let authenticated = true;
  type WorkerApi = Parameters<typeof watchWorkerModel>;
  let current: WorkerApi[2]["model"];
  let thinking: WorkerApi[2]["thinkingLevel"] = "off";
  const worker = watchWorkerModel(
    box,
    {
      setModel: async (model) => {
        applications++;
        current = model;
        return true;
      },
      setThinkingLevel: (level) => {
        thinking = level;
      },
    },
    {
      get model() {
        return current;
      },
      get thinkingLevel() {
        return thinking;
      },
      ui: { notify() {} },
      modelRegistry: {
        find: (provider, id) => ({ provider, id }) as NonNullable<typeof current>,
        hasConfiguredAuth: () => authenticated,
      },
      isIdle: () => idle,
      hasPendingMessages: () => false,
    },
    async (requestedOwner, n) => requestedOwner === owner && n === 1,
  );
  t.after(worker.close);
  const pending = await change({ ...target, default: true });
  assert.equal(pending.application, "pending");
  assert.equal(pending.defaultUpdated, false);
  assert.equal(new ModelRequests(dir, block(4)).request(), undefined);
  assert.equal(store.workerModel("alpha"), null);
  assert.equal(current, undefined);
  idle = true;
  await worker.drain();
  assert.equal(box.result()?.model, target.model);
  assert.equal(box.result()?.pending, undefined);
  assert.equal(store.workerModel("alpha"), null);
  const confirmed = await change({ ...target, default: true });
  assert.equal(confirmed.application, "applied");
  assert.equal(confirmed.defaultUpdated, true);
  assert.equal(store.workerModel("alpha"), target.model);
  const applied = await change({ n: 1, model: "lab/model:batch:low" });
  assert.equal(applied.application, "applied");
  assert.equal(box.result()?.model, "lab/model:batch:low");
  assert.equal(store.workerModel("alpha"), target.model);
  idle = false;
  const beforeTransfer = applications;
  const deferred = await change({ n: 1, model: "lab/model:batch:medium", default: true });
  assert.equal(deferred.application, "pending");
  assert.equal(deferred.defaultUpdated, false);
  assert.equal(store.workerModel("alpha"), target.model);
  owner = "other";
  idle = true;
  await worker.drain();
  assert.equal(box.result()?.error, "Worker ownership changed");
  assert.equal(applications, beforeTransfer);
  assert.equal(store.workerModel("alpha"), target.model);

  owner = "alpha";
  authenticated = false;
  const rejected = await change({ n: 1, model: "lab/model:batch:medium", default: true });
  assert.equal(rejected.application, "rejected");
  assert.match(rejected.result!.error!, /authentication/);
  assert.equal(store.workerModel("alpha"), target.model);
  assert.equal(
    calls().some((args) => args.includes("session.new_window") || args.includes("send-key")),
    false,
  );
});

test("a watcher failure reaches mgrd as an event owned by this manager, not only a UI notice", async (t) => {
  const saved = { block: process.env.REX_BLOCK, path: process.env.PATH };
  process.env.REX_BLOCK = block(1);
  process.env.PATH = "/nonexistent";
  store.db.exec("DELETE FROM events");
  const app = harness();
  t.after(async () => {
    await app.run("off");
    process.env.PATH = saved.path;
    if (saved.block === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = saved.block;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() => reported("worker").length > 0);
  const [event] = reported("worker");
  assert.match(String(event.get("id")), /^watcher:never:[0-9a-f]{16}$/);
  assert.equal(event.get("type"), "worker.watcher.failed");
  assert.equal(event.get("owner"), "alpha");
  assert.equal(event.get("subject"), "worker/alpha");
  assert.ok(app.messages.some((message) => /pi-manager:/.test(message)));
});

function checkpointsFor(
  owner = "alpha",
): { blockId: string; signature: string; report?: { id: string } }[] {
  const path = join(dir, "pi-manager", "checkpoints", `${owner}.jsonl`);
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

const confirmed = () => {
  const journal = checkpointsFor();
  return journal.filter(
    (checkpoint, i) =>
      !checkpoint.report &&
      journal
        .slice(0, i)
        .some(
          (pending) =>
            pending.report &&
            pending.blockId === checkpoint.blockId &&
            pending.signature === checkpoint.signature,
        ),
  );
};

async function mgrdDown(t: { after: (fn: () => Promise<void>) => void }) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
  t.after(async () => {
    if (!server.listening) await listen();
  });
}

const ownRule = (owner: string) => [
  {
    level: "urgent",
    filter: {
      all: [
        { any: [{ exact: { source: "worker" } }, { exact: { source: "bg-bash" } }] },
        { exact: { owner } },
      ],
    },
  },
  { level: "urgent", filter: { exact: { source: "manager", owner } } },
];

test("local managers list responsibilities and deliver without typing, including to self", async () => {
  const app = harness();
  await app.start();
  await app.run("on messaging-fixture");
  await app.run("responsibility Coordinate test releases");
  const listed = (await app.tool("manager_list", {})) as {
    details: Array<{ name: string; responsibility: string; panes: number | null }>;
  };
  assert.deepEqual(
    listed.details.find((s) => s.name === "messaging-fixture"),
    { name: "messaging-fixture", responsibility: "Coordinate test releases", panes: 0 },
  );
  await assert.rejects(
    app.tool("manager_send", { to: "absent-fixture", message: "hello" }),
    /on this host; cross-host delivery is not supported/,
  );
  const sent = (await app.tool("manager_send", { to: "messaging-fixture", message: "hello" })) as {
    details: unknown;
  };
  assert.deepEqual(sent.details, { status: "delivered", to: "messaging-fixture" });
  const row = db
    .prepare("SELECT event FROM events WHERE json_extract(event,'$.subject')=?")
    .get("manager/messaging-fixture");
  const event = JSON.parse(String(row?.event));
  assert.deepEqual(
    Object.fromEntries(Object.entries(event).filter(([key]) => key !== "id" && key !== "time")),
    {
      specversion: "1.0",
      source: "manager",
      type: "manager.message",
      owner: "messaging-fixture",
      subject: "manager/messaging-fixture",
      data: { content: "hello" },
    },
  );
  await app.run("off");
});

function fresh(t: { after: (fn: () => void) => void }) {
  commands.length = 0;
  failing.clear();
  Object.assign(service, { starts: true, installs: 0, refuse: 0 });
  t.after(() => {
    service.starts = false;
    failing.clear();
  });
}

test("when mgrd refuses the connection, /manager on says what it installs, starts it and retries", async (t) => {
  fresh(t);
  await mgrdDown(t);
  const app = harness();
  await app.start([]);
  await app.run("on fresh");
  assert.ok(
    app.messages.some((message) => message.includes("Enabled the daemon. Health check passed.")),
  );
  assert.deepEqual(commands, [[join(dir, "mgrd", "bin", "mgrd"), "service", "enable", "daemon"]]);
  assert.deepEqual(store.rules("fresh"), ownRule("fresh"));
  assert.ok(!app.messages.some((message) => message.startsWith("pi-manager:")));
  await app.run("off");
});

test(
  "concurrent panes enable the daemon once and prepare both subscriptions",
  { timeout: 10000 },
  async (t) => {
    await mgrdDown(t);
    const calls: string[][] = [];
    const supervisor: Host = {
      ...host,
      async run(file, args) {
        if (file === "go") return host.run(file, args);
        assert.deepEqual(args, ["service", "enable", "daemon"]);
        calls.push([file, ...args]);
        await listen();
        return "Enabled the daemon. Health check passed.";
      },
    };
    const names = ["first", "second"];
    const apps = names.map(() => harness(undefined, undefined, (pi) => activate(pi, supervisor)));
    await Promise.all(apps.map((app) => app.start([])));
    await Promise.all(apps.map((app, i) => app.run("on " + names[i])));
    assert.equal(calls.length, 1);
    for (const [i, app] of apps.entries()) {
      assert.deepEqual(store.rules(names[i]), ownRule(names[i]));
      assert.ok(!app.messages.some((m) => m.startsWith("pi-manager:")));
      await app.run("off");
    }
  },
);

test("without Go or an executable the role stays on and the last notice explains recovery", async (t) => {
  await mgrdDown(t);
  rmSync(join(dir, "mgrd", "bin", "mgrd"), { force: true });
  const missing: Host = {
    ...host,
    async run(file) {
      throw Object.assign(Error(file + " not found"), { code: "ENOENT" });
    },
  };
  const app = harness(undefined, undefined, (pi) => activate(pi, missing));
  await app.start([]);
  await app.run("on fresh");
  assert.equal(app.roles.at(-1), "manager");
  const warning = app.messages.at(-1) ?? "";
  assert.match(
    warning,
    /Manager selected \(fresh\), but events are unavailable\. mgrd has not started/,
  );
  assert.equal(app.statuses.at(-1), "manager: fresh (events unavailable)");
  assert.ok(warning.includes(join(dir, "mgrd", "bin", "mgrd")));
  assert.ok(warning.includes("Run /manager on fresh again"));
  assert.equal(store.rules("fresh"), undefined);
  await app.run("off");
});

for (const entry of ["manager on", "reload"] as const) {
  test(`an offline legacy executable never receives service enable on ${entry}`, async (t) => {
    await mgrdDown(t);
    const bin = join(dir, "mgrd", "bin", "mgrd");
    mkdirSync(join(dir, "mgrd", "bin"), { recursive: true });
    writeFileSync(bin, "old executable");
    writeFileSync(`${bin}.source-sha256`, "stale");
    const attempts: string[][] = [];
    const legacy: Host = {
      ...host,
      async run(file, args) {
        if (file === "go") throw Error("build failed");
        assert.equal(file, bin);
        attempts.push(args);
        return "Usage: mgrd COMMAND\n\n  service-name          Print the profile service name.\n";
      },
    };
    const app = harness(undefined, undefined, (pi) => activate(pi, legacy));
    if (entry === "reload") {
      await app.start(
        [{ type: "custom", customType: "pi-manager-enabled", data: "legacy-offline" }],
        {
          reason: "reload",
        },
      );
    } else {
      await app.start([]);
      await app.run("on legacy-offline");
    }
    assert.deepEqual(attempts, [["help"]]);
    assert.match(
      app.messages.at(-1) ?? "",
      /No mgrd daemon is running and the installed executable does not support `service`/,
    );
    assert.equal(app.statuses.at(-1), "manager: legacy-offline (events unavailable)");
    assert.equal(store.rules("legacy-offline"), undefined);
    await app.run("off");
  });
}

test("restoring with stale mgrd and no Go warns once, and /manager on retries", async () => {
  const bin = join(dir, "mgrd", "bin", "mgrd");
  mkdirSync(join(dir, "mgrd", "bin"), { recursive: true });
  writeFileSync(bin, "old executable");
  writeFileSync(`${bin}.source-sha256`, "stale");
  let attempts = 0;
  const missing: Host = {
    ...host,
    async run(file, args) {
      assert.equal(file, "go");
      if (++attempts < 3) throw Object.assign(Error("go not found"), { code: "ENOENT" });
      return host.run(file, args);
    },
  };
  const app = harness(undefined, undefined, (pi) => activate(pi, missing));
  await app.start([{ type: "custom", customType: "pi-manager-enabled", data: "alpha" }]);
  await app.run("on alpha");
  assert.equal(attempts, 2);
  assert.equal(
    app.messages.filter((message) => message.includes("mgrd is behind its source code")).length,
    1,
  );
  assert.equal(readFileSync(bin, "utf8"), "old executable");
  await app.run("on alpha");
  assert.equal(attempts, 3);
  assert.equal(readFileSync(bin, "utf8"), "fake executable");
  await app.run("off");
});

for (const failure of ["build", "timeout", "rename"] as const) {
  test(`an old mgrd starts and creates a subscription after ${failure} fails`, async (t) => {
    fresh(t);
    await mgrdDown(t);
    const owner = `refresh-${failure}`;
    const bin = join(dir, "mgrd", "bin", "mgrd");
    mkdirSync(join(dir, "mgrd", "bin"), { recursive: true });
    writeFileSync(bin, "old executable");
    writeFileSync(`${bin}.source-sha256`, "old stamp");
    let oldExecutableRuns = 0;
    const failingBuild: Host = {
      ...host,
      async run(file, args) {
        if (file === "go") {
          if (failure === "build") throw Object.assign(Error("compile error"), { code: 1 });
          if (failure === "timeout")
            throw Object.assign(Error("build timed out"), { killed: true, signal: "SIGTERM" });
          return "";
        }
        if (args[0] === "help") return "  service               Manage profile login services.\n";
        if (args[0] === "service" && args[1] === "enable") {
          assert.equal(file, bin);
          assert.equal(readFileSync(bin, "utf8"), "old executable");
          oldExecutableRuns++;
        }
        return host.run(file, args);
      },
    };
    const app = harness(undefined, undefined, (pi) => activate(pi, failingBuild));
    await app.start([]);
    await app.run(`on ${owner}`);
    assert.equal(oldExecutableRuns, 1);
    assert.equal(service.installs, 1);
    assert.deepEqual(store.rules(owner), ownRule(owner));
    await app.run(`on ${owner}`);
    assert.equal(
      app.messages.filter((message) => message.includes("mgrd is behind its source code")).length,
      1,
    );
    assert.equal(readFileSync(bin, "utf8"), "old executable");
    assert.equal(readFileSync(`${bin}.source-sha256`, "utf8"), "old stamp");
    await app.run("off");
  });
}

test(
  "three concurrent managers receive events when one build and one lock wait time out",
  { timeout: 15_000 },
  async (t) => {
    const bin = join(dir, "mgrd", "bin", "mgrd");
    const lock = `${bin}.lock`;
    const stamp = `${bin}.source-sha256`;
    mkdirSync(join(dir, "mgrd", "bin"), { recursive: true });
    writeFileSync(bin, "old executable");
    writeFileSync(stamp, "old stamp");
    const owners = ["pane-one", "pane-two", "pane-three"];
    const firstBuild = Promise.withResolvers<void>();
    const secondBuild = Promise.withResolvers<number>();
    const failFirst = Promise.withResolvers<void>();
    const finishSecond = Promise.withResolvers<void>();
    const waiting = owners.map(() => Promise.withResolvers<void>());
    const scope = new AsyncLocalStorage<number>();
    const reading = [false, false, false];
    const reads = [0, 0, 0];
    const now = Date.now.bind(Date);
    let timedOutPane: number | undefined;
    t.mock.method(Date, "now", () => {
      const pane = scope.getStore();
      if (pane !== undefined && reading[pane] && ++reads[pane] === 2) waiting[pane].resolve();
      return now() + (timedOutPane !== undefined && pane === timedOutPane ? 311_000 : 0);
    });
    const builders: number[] = [];
    const apps = owners.map((_owner, i) =>
      harness(undefined, undefined, (pi) =>
        activate(pi, {
          ...host,
          get platform(): Host["platform"] {
            reading[i] = true;
            return "linux";
          },
          async run(file, args) {
            if (file !== "go") return host.run(file, args);
            builders.push(i);
            if (i === 0) {
              firstBuild.resolve();
              await failFirst.promise;
              throw Object.assign(Error("build timed out"), { killed: true, signal: "SIGTERM" });
            }
            assert.equal(builders.length, 2, "the remaining pane must not build");
            secondBuild.resolve(i);
            await finishSecond.promise;
            return host.run(file, args);
          },
        }),
      ),
    );
    t.after(() => {
      failFirst.resolve();
      finishSecond.resolve();
    });
    await Promise.all(apps.map((app) => app.start([])));
    const on = (i: number) => scope.run(i, () => apps[i].run(`on ${owners[i]}`));
    const one = on(0);
    await firstBuild.promise;
    const commands = [one, on(1), on(2)];
    await Promise.all([waiting[1].promise, waiting[2].promise]);
    failFirst.resolve();
    const second = await secondBuild.promise;
    const last = 3 - second;
    timedOutPane = last;
    await commands[last];
    assert.deepEqual(builders, [0, second]);
    assert.equal(readFileSync(bin, "utf8"), "old executable");
    assert.equal(readFileSync(stamp, "utf8"), "old stamp");
    assert.match(readFileSync(lock, "utf8"), new RegExp(`\\n${process.pid}\\n$`));
    const warnings = apps[last].messages.filter((message) =>
      message.includes("mgrd is behind its source code"),
    );
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(lock));
    assert.ok(warnings[0].includes(`holder PID: ${process.pid}`));
    async function receive(owner: string) {
      assert.deepEqual(store.rules(owner), ownRule(owner));
      const posted = await fetch(new URL("/events", backend.origin), {
        method: "POST",
        headers: { "Content-Type": "application/cloudevents+json" },
        body: JSON.stringify({
          specversion: "1.0",
          id: `lock-test-${owner}`,
          source: "worker",
          type: "worker.done",
          owner,
        }),
      });
      assert.equal(posted.status, 201);
      const reply = await fetch(new URL(`/subscriptions/${owner}/events`, backend.origin), {
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(reply.status, 200);
      const { events } = (await reply.json()) as { events: { event: { id: string } }[] };
      assert.ok(events.some(({ event }) => event.id === `lock-test-${owner}`));
    }
    await receive(owners[last]);
    finishSecond.resolve();
    await Promise.all(commands);
    await Promise.all([receive(owners[0]), receive(owners[second])]);
    await Promise.all(apps.map((app) => app.run("off")));
  },
);

test("after a failed install, the same /manager on <name> tries again", async (t) => {
  fresh(t);
  service.refuse = 1;
  await mgrdDown(t);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  assert.equal(service.installs, 1);
  assert.ok(
    app.messages.some((message) => /no user bus\. Run \/manager on alpha again/.test(message)),
  );
  await app.run("on alpha");
  assert.equal(service.installs, 2);
  assert.ok(server.listening);
  await app.run("off");
});

test("rules that mgrd cannot read are reported instead of treated as existing", async (t) => {
  fresh(t);
  failing.set("/subscriptions/broken/rules", 500);
  const app = harness();
  await app.start([]);
  await app.run("on broken");
  assert.ok(
    app.messages.some((message) => /answered 500 reading the rules of broken/.test(message)),
  );
  assert.equal(store.rules("broken"), undefined);
  failing.clear();
  await app.run("on broken");
  assert.deepEqual(store.rules("broken"), ownRule("broken"));
  await app.run("off");
});

test("an existing subscription keeps its rules and a current mgrd is left alone", async (t) => {
  fresh(t);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  assert.deepEqual(store.rules("alpha"), [
    { level: "general", filter: { prefix: { source: "" } } },
  ]);
  assert.deepEqual(commands, []);
  await app.run("off");
});

test("the same watcher failure after a successful reconnect is reported again", async (t) => {
  process.env.REX_BLOCK = block(50);
  t.after(() => delete process.env.REX_BLOCK);
  store.db.exec("DELETE FROM events");
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  writeFileSync(files.drop, "");
  const app = harness();
  t.after(() => app.run("off"));
  await app.start([]);
  await app.run("on alpha");
  await eventually(() => reported("worker").length >= 2);
  const failures = reported("worker");
  assert.deepEqual(
    failures.slice(0, 2).map((event) => event.get("type")),
    ["worker.watcher.failed", "worker.watcher.failed"],
  );
  assert.notEqual(failures[0].get("id"), failures[1].get("id"));
  assert.doesNotMatch(String(failures[0].get("id")), /^watcher:never:/);
});

test("a first done report that mgrd missed is sent once by the rebuilt session", async (t) => {
  process.env.REX_BLOCK = block(50);
  t.after(() => delete process.env.REX_BLOCK);
  store.db.exec("DELETE FROM events");
  const working = { state: "working", updated_at: "2026-12-07T00:00:00Z" };
  const done = { state: "done", updated_at: "2026-12-07T00:01:00Z" };
  atomicWrite(files.status, JSON.stringify(working));
  await mgrdDown(t);
  const before = harness();
  t.after(() => before.stop());
  await before.start([]);
  await before.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.status, JSON.stringify(done));
  writeFileSync(
    files.event,
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record: done },
          },
        },
      },
    }),
  );
  await eventually(() => checkpointsFor().some((checkpoint) => checkpoint.report));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await before.run("off");
  assert.deepEqual(reported("worker"), []);
  assert.deepEqual(confirmed(), []);
  await listen();
  const after = harness();
  t.after(() => after.run("off"));
  await after.start(before.entries());
  await after.run("on alpha");
  await eventually(() => confirmed().length === 1);
  await after.run("off");
  await after.run("on alpha");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(
    reported("worker").map((event) => [event.get("type"), event.get("subject")]),
    [["worker.done", "worker/alpha/1"]],
  );
});

async function finishPiSession(
  t: { after: (fn: () => Promise<void>) => void },
  entries: Record<string, unknown>[],
  status: { state: string; msg?: string; updated_at: string } = {
    state: "done",
    updated_at: "2026-12-07T00:01:00Z",
  },
  expectedType = `worker.${status.state}`,
) {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000001";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [{ type: "session", id }, ...entries].map((line) => JSON.stringify(line)).join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.status, JSON.stringify(status));
  writeFileSync(
    files.event,
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record: status },
          },
        },
      },
    }),
  );
  await eventually(() => reported("worker").length === 1);
  const [event] = reported("worker");
  assert.equal(event.get("type"), expectedType);
  const data = event.get("data");
  assert.ok(data && typeof data === "object");
  return new Map(Object.entries(data));
}

async function finishPi(t: { after: (fn: () => Promise<void>) => void }, reply?: string) {
  if (reply === undefined) {
    process.env.REX_BLOCK = block(50);
    store.db.exec("DELETE FROM events");
    writeFileSync(files.resume, JSON.stringify({ records: [] }));
    const done = { state: "done", updated_at: "2026-12-07T00:01:00Z" };
    writeFileSync(
      files.status,
      JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
    );
    const app = harness();
    t.after(async () => {
      await app.run("off");
      delete process.env.REX_BLOCK;
    });
    await app.start([]);
    await app.run("on alpha");
    await eventually(() =>
      readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
    );
    atomicWrite(files.status, JSON.stringify(done));
    writeFileSync(
      files.event,
      JSON.stringify({
        type: "session_event",
        payload: {
          event: {
            type: "block_event",
            payload: {
              block_id: block(1),
              name: "program_status_changed",
              payload: { id: "", record: done },
            },
          },
        },
      }),
    );
    await eventually(() => reported("worker").length === 1);
    const [event] = reported("worker");
    assert.equal(event.get("type"), "worker.done");
    const data = event.get("data");
    assert.ok(data && typeof data === "object");
    return new Map(Object.entries(data));
  }
  return finishPiSession(t, [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-07T00:00:10Z",
      message: { role: "user", content: "brief" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-07T00:00:50Z",
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
    },
  ]);
}

test("a done report carries the worker's turn reply with neutral wording", async (t) => {
  const reply = "## Result\n\nPR opened.\n\nDecision needed: merge now or wait for review?";
  const data = await finishPi(t, reply);
  assert.equal(data.get("reply"), reply);
  assert.equal(data.get("truncated"), undefined);
  assert.match(
    String(data.get("content")),
    /Worker 1 .*turn ended \(outcome unverified\).*PR opened.*reply=pi-transcript/,
  );
  assert.doesNotMatch(String(data.get("content")), /: done\b/);
});

test("a long reply is cut at the cap and notes that worker_reply reads the latest reply", async (t) => {
  const reply = `${"é".repeat(20_000)}TAIL`;
  const data = await finishPi(t, reply);
  const carried = String(data.get("reply"));
  assert.equal(data.get("truncated"), true);
  assert.ok(Buffer.byteLength(carried) <= 16_384);
  assert.ok(reply.startsWith(carried));
  assert.doesNotMatch(carried, /TAIL/);
  assert.match(String(data.get("content")), /worker_reply reads the worker's latest reply/);
  assert.doesNotMatch(String(data.get("content")), /for the rest/);
});

test("a done report does not copy terminal fallback into the reply field", async (t) => {
  const data = await finishPi(t);
  assert.equal(data.has("reply"), false);
  assert.match(String(data.get("content")), /reply=terminal/);
});

test("manual /compact finishing without a new assistant reply does not attach the prior turn reply", async (t) => {
  const data = await finishPiSession(t, [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-07T00:00:10Z",
      message: { role: "user", content: "brief A" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-07T00:00:30Z",
      message: { role: "assistant", content: [{ type: "text", text: "A-only reply" }] },
    },
    {
      type: "compaction",
      id: "c1",
      parentId: "a1",
      timestamp: "2026-12-07T00:00:55Z",
      summary: "compacted",
    },
  ]);
  assert.equal(data.has("reply"), false);
  assert.doesNotMatch(String(data.get("content")), /A-only reply/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
});

test("a turn ending with no new assistant reply after a new user message does not attach the prior turn reply", async (t) => {
  const data = await finishPiSession(t, [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-07T00:00:10Z",
      message: { role: "user", content: "brief A" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-07T00:00:30Z",
      message: { role: "assistant", content: [{ type: "text", text: "old turn A reply" }] },
    },
    {
      type: "message",
      id: "u2",
      parentId: "a1",
      timestamp: "2026-12-07T00:00:50Z",
      message: { role: "user", content: "brief B" },
    },
  ]);
  assert.equal(data.has("reply"), false);
  assert.doesNotMatch(String(data.get("content")), /old turn A reply/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
});

test("an OSC error turn reads consecutive Pi errors across context_edit and does not attach an older reply", async (t) => {
  const data = await finishPiSession(
    t,
    [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:10Z",
        message: { role: "user", content: "older brief" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:20Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "older completed reply" }],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-07T00:00:40Z",
        message: { role: "user", content: "new brief" },
      },
      {
        type: "message",
        id: "e1",
        parentId: "u2",
        timestamp: "2026-12-07T00:00:41Z",
        message: {
          role: "assistant",
          provider: "provider-a",
          model: "model-a",
          stopReason: "error",
          errorMessage: "All credentials for model-a are cooling down.",
          content: [],
        },
      },
      {
        type: "context_edit",
        id: "ce1",
        parentId: "e1",
        timestamp: "2026-12-07T00:00:42Z",
        targetId: "e1",
        replacement: null,
      },
      {
        type: "message",
        id: "e2",
        parentId: "ce1",
        timestamp: "2026-12-07T00:00:45Z",
        message: {
          role: "assistant",
          provider: "provider-a",
          model: "model-a",
          stopReason: "error",
          errorMessage: "All credentials for model-a are cooling down (retry).",
          content: [],
        },
      },
      {
        type: "context_edit",
        id: "ce2",
        parentId: "e2",
        timestamp: "2026-12-07T00:00:46Z",
        targetId: "e2",
        replacement: null,
      },
      {
        type: "message",
        id: "e3",
        parentId: "ce2",
        timestamp: "2026-12-07T00:00:50Z",
        message: {
          role: "assistant",
          provider: "provider-b",
          model: "model-b",
          stopReason: "error",
          errorMessage: "Usage limit reached.",
          content: [],
        },
      },
    ],
    { state: "error", msg: "Usage limit reached.", updated_at: "2026-12-07T00:01:00Z" },
    "worker.error",
  );
  assert.equal(data.has("reply"), false);
  assert.doesNotMatch(String(data.get("content")), /older completed reply/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
  assert.match(String(data.get("content")), /cooling down.*Usage limit reached/s);
  const errors = data.get("errors");
  assert.ok(Array.isArray(errors));
  assert.deepEqual(
    errors.map((e: Record<string, unknown>) => [e.provider, e.model, e.message]),
    [
      ["provider-a", "model-a", "All credentials for model-a are cooling down."],
      ["provider-a", "model-a", "All credentials for model-a are cooling down (retry)."],
      ["provider-b", "model-b", "Usage limit reached."],
    ],
  );
});

test("opening and closing a dialog after turn A (working->done->blocked->done with no new JSONL) does not re-attach A's reply", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000002";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:10Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:30Z",
        message: { role: "assistant", content: [{ type: "text", text: "A-only: no new run" }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: {
    state: string;
    kind?: string;
    msg?: string;
    updated_at: string;
  }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({ state: "done", updated_at: "2026-12-07T00:00:35Z" }),
      statusEvent({
        state: "blocked",
        kind: "auth",
        msg: "Login dialog",
        updated_at: "2026-12-07T00:00:40Z",
      }),
      statusEvent({ state: "done", updated_at: "2026-12-07T00:00:45Z" }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 3);
  const third = reported("worker")[2];
  assert.equal(third.get("type"), "worker.done");
  const data = new Map(Object.entries(third.get("data") as Record<string, unknown>));
  assert.equal(data.has("reply"), false);
  assert.doesNotMatch(String(data.get("content")), /A-only: no new run/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
});

test("manual /compact failing after an earlier error turn keeps the OSC error instead of prior errors", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000003";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:10Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "e1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:20Z",
        message: {
          role: "assistant",
          provider: "provider-a",
          model: "model-a",
          stopReason: "error",
          errorMessage: "prior credentials cooldown",
          content: [],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({
        state: "error",
        msg: "prior credentials cooldown",
        updated_at: "2026-12-07T00:00:25Z",
      }),
      statusEvent({ state: "working", updated_at: "2026-12-07T00:00:30Z" }),
      statusEvent({
        state: "error",
        msg: "Compaction failed: Nothing to compact (session too small)",
        updated_at: "2026-12-07T00:00:35Z",
      }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 2);
  const second = reported("worker")[1];
  assert.equal(second.get("type"), "worker.error");
  const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
  assert.equal(data.has("errors"), false);
  assert.match(String(data.get("content")), /Compaction failed: Nothing to compact/);
  assert.doesNotMatch(String(data.get("content")), /prior credentials cooldown/);
});

test("an active turn that unblocks and writes a new reply still attaches that reply", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000004";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:05Z",
        message: { role: "user", content: "brief" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:25Z",
        message: { role: "assistant", content: [{ type: "text", text: "Finished after unblock" }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: {
    state: string;
    kind?: string;
    msg?: string;
    updated_at: string;
  }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({
        state: "blocked",
        kind: "permission",
        msg: "Approve background command? bg1 (rm -rf)",
        updated_at: "2026-12-07T00:00:15Z",
      }),
      statusEvent({ state: "done", updated_at: "2026-12-07T00:00:30Z" }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 2);
  const [first, second] = reported("worker");
  assert.equal(first.get("type"), "worker.blocked");
  assert.match(
    String((first.get("data") as { content: string }).content),
    /blocked \(permission\).*Approve background command\? bg1 \(rm -rf\)/,
  );
  assert.equal(second.get("type"), "worker.done");
  const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
  assert.equal(data.get("reply"), "Finished after unblock");
  assert.match(String(data.get("content")), /reply=pi-transcript/);
});

test("auto-compaction at the end of a turn (working->working(Compacting context)->working->done) still attaches that turn's reply", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000005";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:10Z",
        message: { role: "user", content: "brief B" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:30Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Turn B reply before auto-compaction" }],
        },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "a1",
        timestamp: "2026-12-07T00:00:40Z",
        summary: "auto-compacted",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({
        state: "working",
        msg: "Compacting context",
        updated_at: "2026-12-07T00:00:35Z",
      }),
      statusEvent({ state: "working", updated_at: "2026-12-07T00:00:45Z" }),
      statusEvent({ state: "done", updated_at: "2026-12-07T00:00:50Z" }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 1);
  const [first] = reported("worker");
  assert.equal(first.get("type"), "worker.done");
  const data = new Map(Object.entries(first.get("data") as Record<string, unknown>));
  assert.equal(data.get("reply"), "Turn B reply before auto-compaction");
  assert.match(String(data.get("content")), /reply=pi-transcript/);
});

for (const restart of ["confirmed", "quit", "off-on"] as const) {
  const restore = restart === "confirmed";
  test(`${restart}: opening and closing a dialog across a watcher restart does not re-attach A's reply`, async (t) => {
    process.env.REX_BLOCK = block(50);
    store.db.exec("DELETE FROM events");
    const id = "01a00000-0000-7000-8000-000000000006";
    const sessions = join(dir, "pi-sessions");
    rmSync(sessions, { recursive: true, force: true });
    mkdirSync(sessions);
    writeFileSync(
      join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
      [
        { type: "session", id },
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-07T00:00:10Z",
          message: { role: "user", content: "brief A" },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-07T00:00:35Z",
          message: { role: "assistant", content: [{ type: "text", text: "A-only: no new run" }] },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    writeFileSync(
      files.resume,
      JSON.stringify({
        records: [
          {
            command: ["pi", "--session", id, "--session-dir", sessions],
            owner: { pid: 1, name: "node" },
            reported_at: "2026-12-07T00:00:00Z",
          },
        ],
      }),
    );
    const statusEvent = (record: {
      state: string;
      kind?: string;
      msg?: string;
      updated_at: string;
    }) =>
      JSON.stringify({
        type: "session_event",
        payload: {
          event: {
            type: "block_event",
            payload: {
              block_id: block(1),
              name: "program_status_changed",
              payload: { id: "", record },
            },
          },
        },
      });
    const doneA = { state: "done", updated_at: "2026-12-07T00:00:35Z" };
    writeFileSync(
      files.status,
      JSON.stringify(restore ? { state: "working", updated_at: "2026-12-07T00:00:00Z" } : doneA),
    );
    if (!restore) {
      const view = JSON.parse(readFileSync(files.view, "utf8"));
      view.windows = view.windows.slice(0, 1);
      writeFileSync(files.view, JSON.stringify(view));
    }
    let app = harness();
    t.after(async () => {
      await app.run("off");
      delete process.env.REX_BLOCK;
    });
    await app.start([]);
    await app.run("on alpha");
    await eventually(() =>
      readFileSync(files.log, "utf8").includes(`"-b","${block(restore ? 3 : 1)}","program_status"`),
    );
    if (restore) {
      atomicWrite(files.status, JSON.stringify(doneA));
      atomicWrite(files.event, statusEvent(doneA));
      await eventually(() => reported("worker").length === 1 && confirmed().length === 1);
      await app.run("off");
      rmSync(files.event, { force: true });
      writeFileSync(files.log, "");
      await app.run("on alpha");
      await eventually(() =>
        readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
      );
    } else {
      assert.deepEqual(reported("worker"), []);
    }
    const blocked = {
      state: "blocked",
      kind: "auth",
      msg: "Login dialog",
      updated_at: "2026-12-07T00:00:40Z",
    };
    const closed = { state: "done", updated_at: "2026-12-07T00:00:45Z" };
    if (restore) {
      writeFileSync(files.event, [statusEvent(blocked), statusEvent(closed)].join("\n"));
    } else {
      writeFileSync(files.event, statusEvent(blocked));
      await eventually(() => confirmed().length === 1);
      assert.deepEqual(
        reported("worker").map((event) => event.get("type")),
        ["worker.blocked"],
      );
      atomicWrite(files.status, JSON.stringify(blocked));
      rmSync(files.event, { force: true });
      if (restart === "quit") {
        await app.stop();
        app = harness();
        await app.start([enabled("alpha")]);
      } else {
        await app.run("off");
        await app.run("on alpha");
      }
      writeFileSync(files.event, statusEvent(closed));
    }
    const baseline = restore ? 1 : 0;
    await eventually(() => reported("worker").length >= baseline + 2);
    const events = reported("worker").slice(baseline);
    assert.deepEqual(
      events.map((event) => event.get("type")),
      ["worker.blocked", "worker.done"],
    );
    await eventually(() => confirmed().length === baseline + 2);
    const third = events.at(-1)!;
    assert.equal(third.get("type"), "worker.done");
    const data = new Map(Object.entries(third.get("data") as Record<string, unknown>));
    assert.equal(data.has("reply"), false);
    assert.doesNotMatch(String(data.get("content")), /A-only: no new run/);
    assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
    if (!restore) {
      const first = checkpointsFor().find((entry) => entry.blockId === block(1));
      assert.deepEqual(first?.signature, JSON.stringify(["done", null, null, doneA.updated_at]));
      assert.equal(first?.report, undefined);
    }
  });
}

for (const restore of [true, false]) {
  test(`${restore ? "with a confirmed checkpoint" : "with an empty journal"}, a failed manual /compact keeps its OSC error instead of A's errors`, async (t) => {
    process.env.REX_BLOCK = block(50);
    store.db.exec("DELETE FROM events");
    const id = "01a00000-0000-7000-8000-000000000007";
    const sessions = join(dir, "pi-sessions");
    rmSync(sessions, { recursive: true, force: true });
    mkdirSync(sessions);
    writeFileSync(
      join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
      [
        { type: "session", id },
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-07T00:00:10Z",
          message: { role: "user", content: "brief A" },
        },
        {
          type: "message",
          id: "e1",
          parentId: "u1",
          timestamp: "2026-12-07T00:00:25Z",
          message: {
            role: "assistant",
            provider: "provider-a",
            model: "model-a",
            stopReason: "error",
            errorMessage: "prior credentials cooldown",
            content: [],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    writeFileSync(
      files.resume,
      JSON.stringify({
        records: [
          {
            command: ["pi", "--session", id, "--session-dir", sessions],
            owner: { pid: 1, name: "node" },
            reported_at: "2026-12-07T00:00:00Z",
          },
        ],
      }),
    );
    const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
      JSON.stringify({
        type: "session_event",
        payload: {
          event: {
            type: "block_event",
            payload: {
              block_id: block(1),
              name: "program_status_changed",
              payload: { id: "", record },
            },
          },
        },
      });
    const errA = {
      state: "error",
      msg: "prior credentials cooldown",
      updated_at: "2026-12-07T00:00:25Z",
    };
    writeFileSync(
      files.status,
      JSON.stringify(restore ? { state: "working", updated_at: "2026-12-07T00:00:00Z" } : errA),
    );
    const app = harness();
    t.after(async () => {
      await app.run("off");
      delete process.env.REX_BLOCK;
    });
    await app.start([]);
    await app.run("on alpha");
    await eventually(() =>
      readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
    );
    if (restore) {
      atomicWrite(files.status, JSON.stringify(errA));
      atomicWrite(files.event, statusEvent(errA));
      await eventually(() => reported("worker").length === 1 && confirmed().length === 1);
      await app.run("off");
      rmSync(files.event, { force: true });
      writeFileSync(files.log, "");
      await app.run("on alpha");
      await eventually(() =>
        readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
      );
    } else {
      const sig = JSON.stringify(["error", null, errA.msg, errA.updated_at]);
      await eventually(() =>
        checkpointsFor().some(
          (entry) => entry.blockId === block(1) && entry.signature === sig && !entry.report,
        ),
      );
      assert.deepEqual(reported("worker"), []);
    }
    writeFileSync(
      files.event,
      [
        statusEvent({ state: "working", updated_at: "2026-12-07T00:00:30Z" }),
        statusEvent({
          state: "error",
          msg: "Compaction failed: Nothing to compact (session too small)",
          updated_at: "2026-12-07T00:00:35Z",
        }),
      ].join("\n"),
    );
    const baseline = restore ? 1 : 0;
    await eventually(() => reported("worker").length >= baseline + 1);
    const events = reported("worker").slice(baseline);
    assert.deepEqual(
      events.map((event) => event.get("type")),
      ["worker.error"],
    );
    await eventually(() => confirmed().length === baseline + 1);
    const second = events.at(-1)!;
    assert.equal(second.get("type"), "worker.error");
    const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
    assert.equal(data.has("errors"), false);
    assert.match(String(data.get("content")), /Compaction failed: Nothing to compact/);
    assert.doesNotMatch(String(data.get("content")), /prior credentials cooldown/);
  });
}

test("after restoring while worker is blocked (auth), closing the dialog does not re-attach A's reply", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000008";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:10Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:30Z",
        message: { role: "assistant", content: [{ type: "text", text: "R30 A" }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: {
    state: string;
    kind?: string;
    msg?: string;
    updated_at: string;
  }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  const doneA = { state: "done", updated_at: "2026-12-07T00:00:35Z" };
  const blockedAuth = {
    state: "blocked",
    kind: "auth",
    msg: "Login dialog",
    updated_at: "2026-12-07T00:00:40Z",
  };
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.status, JSON.stringify(blockedAuth));
  atomicWrite(files.event, [statusEvent(doneA), statusEvent(blockedAuth)].join("\n"));
  await eventually(() => reported("worker").length === 2 && confirmed().length === 2);
  await app.run("off");
  rmSync(files.event, { force: true });
  writeFileSync(files.log, "");
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.event, statusEvent({ state: "done", updated_at: "2026-12-07T00:00:45Z" }));
  const forWorker1 = () =>
    reported("worker").filter((event) => event.get("subject") === "worker/alpha/1");
  await eventually(() => forWorker1().length === 3);
  const third = forWorker1()[2];
  assert.equal(third.get("type"), "worker.done");
  const data = new Map(Object.entries(third.get("data") as Record<string, unknown>));
  assert.equal(data.has("reply"), false);
  assert.doesNotMatch(String(data.get("content")), /R30 A/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
});

test("aborting a retrying turn to idle before a failed /compact keeps the compaction OSC error instead of B's 429", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000009";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:05Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:10Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "A ok" }],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-07T00:00:20Z",
        message: { role: "user", content: "brief B" },
      },
      {
        type: "message",
        id: "e1",
        parentId: "u2",
        timestamp: "2026-12-07T00:00:22Z",
        message: {
          role: "assistant",
          provider: "provider-b",
          model: "model-b",
          stopReason: "error",
          errorMessage: "429 Too Many Requests (B fixture)",
          content: [],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({ state: "done", updated_at: "2026-12-07T00:00:15Z" }),
      statusEvent({ state: "working", updated_at: "2026-12-07T00:00:20Z" }),
      statusEvent({ state: "idle", updated_at: "2026-12-07T00:00:25Z" }),
      statusEvent({
        state: "working",
        msg: "Compacting context",
        updated_at: "2026-12-07T00:00:26Z",
      }),
      statusEvent({
        state: "error",
        msg: "Compaction failed: Nothing to compact (session too small)",
        updated_at: "2026-12-07T00:00:30Z",
      }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 2);
  const second = reported("worker")[1];
  assert.equal(second.get("type"), "worker.error");
  const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
  assert.equal(data.has("errors"), false);
  assert.match(String(data.get("content")), /Compaction failed: Nothing to compact/);
  assert.doesNotMatch(String(data.get("content")), /429 Too Many Requests/);
});

test("after restoring on an idle snapshot following an aborted 429 retry, a failed /compact keeps its OSC error instead of B's 429", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000010";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:05Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:10Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "A ok" }],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-07T00:00:20Z",
        message: { role: "user", content: "brief B" },
      },
      {
        type: "message",
        id: "e1",
        parentId: "u2",
        timestamp: "2026-12-07T00:00:22Z",
        message: {
          role: "assistant",
          provider: "provider-b",
          model: "model-b",
          stopReason: "error",
          errorMessage: "429 Too Many Requests (R31 B)",
          content: [],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  const doneA = { state: "done", updated_at: "2026-12-07T00:00:15Z" };
  const idleB = { state: "idle", updated_at: "2026-12-07T00:00:25Z" };
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.status, JSON.stringify(idleB));
  writeFileSync(
    files.event,
    [
      statusEvent(doneA),
      statusEvent({ state: "working", updated_at: "2026-12-07T00:00:20Z" }),
      statusEvent(idleB),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 1 && confirmed().length === 1);
  await app.run("off");
  rmSync(files.event, { force: true });
  writeFileSync(files.log, "");
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({
        state: "working",
        msg: "Compacting context",
        updated_at: "2026-12-07T00:00:26Z",
      }),
      statusEvent({
        state: "error",
        msg: "Compaction failed: Nothing to compact (session too small)",
        updated_at: "2026-12-07T00:00:30Z",
      }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 2);
  const second = reported("worker")[1];
  assert.equal(second.get("type"), "worker.error");
  const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
  assert.equal(data.has("errors"), false);
  assert.match(String(data.get("content")), /Compaction failed: Nothing to compact/);
  assert.doesNotMatch(String(data.get("content")), /429 Too Many Requests/);
});

test("after restoring on an idle snapshot following an aborted stream, a failed /compact does not mark B's partial reply as reply=pi-transcript", async (t) => {
  process.env.REX_BLOCK = block(50);
  store.db.exec("DELETE FROM events");
  const id = "01a00000-0000-7000-8000-000000000011";
  const sessions = join(dir, "pi-sessions");
  rmSync(sessions, { recursive: true, force: true });
  mkdirSync(sessions);
  writeFileSync(
    join(sessions, `2026-12-07T00-00-00-000Z_${id}.jsonl`),
    [
      { type: "session", id },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-07T00:00:05Z",
        message: { role: "user", content: "brief A" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-07T00:00:10Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "A ok" }],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-07T00:00:20Z",
        message: { role: "user", content: "brief B" },
      },
      {
        type: "message",
        id: "a2",
        parentId: "u2",
        timestamp: "2026-12-07T00:00:22Z",
        message: {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "R31 B partial" }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  writeFileSync(
    files.resume,
    JSON.stringify({
      records: [
        {
          command: ["pi", "--session", id, "--session-dir", sessions],
          owner: { pid: 1, name: "node" },
          reported_at: "2026-12-07T00:00:00Z",
        },
      ],
    }),
  );
  const statusEvent = (record: { state: string; msg?: string; updated_at: string }) =>
    JSON.stringify({
      type: "session_event",
      payload: {
        event: {
          type: "block_event",
          payload: {
            block_id: block(1),
            name: "program_status_changed",
            payload: { id: "", record },
          },
        },
      },
    });
  const doneA = { state: "done", updated_at: "2026-12-07T00:00:15Z" };
  const idleB = { state: "idle", updated_at: "2026-12-07T00:00:25Z" };
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const app = harness();
  t.after(async () => {
    await app.run("off");
    delete process.env.REX_BLOCK;
  });
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  atomicWrite(files.status, JSON.stringify(idleB));
  writeFileSync(
    files.event,
    [
      statusEvent(doneA),
      statusEvent({ state: "working", updated_at: "2026-12-07T00:00:20Z" }),
      statusEvent(idleB),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 1 && confirmed().length === 1);
  await app.run("off");
  rmSync(files.event, { force: true });
  writeFileSync(files.log, "");
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(`"-b","${block(3)}","program_status"`),
  );
  writeFileSync(
    files.event,
    [
      statusEvent({
        state: "working",
        msg: "Compacting context",
        updated_at: "2026-12-07T00:00:26Z",
      }),
      statusEvent({
        state: "error",
        msg: "Compaction failed: Nothing to compact (session too small)",
        updated_at: "2026-12-07T00:00:30Z",
      }),
    ].join("\n"),
  );
  await eventually(() => reported("worker").length === 2);
  const second = reported("worker")[1];
  assert.equal(second.get("type"), "worker.error");
  const data = new Map(Object.entries(second.get("data") as Record<string, unknown>));
  assert.equal(data.has("reply"), false);
  assert.match(String(data.get("content")), /Compaction failed: Nothing to compact/);
  assert.doesNotMatch(String(data.get("content")), /reply=pi-transcript/);
});

test("a worker finishing between same-owner sessions is reported once", async (t) => {
  process.env.REX_BLOCK = block(50);
  t.after(() => delete process.env.REX_BLOCK);
  store.db.exec("DELETE FROM events");
  const source = join(dir, "watcher-gap-source.jsonl");
  const target = join(dir, "watcher-gap-target.jsonl");
  writeFileSync(source, JSON.stringify(enabled("alpha")));
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  const before = harness(source);
  const after = harness(target);
  t.after(() => after.stop());
  await before.start([enabled("alpha")]);
  await eventually(() =>
    calls().some((args) => args.includes("program_status") && args.includes(block(3))),
  );
  await before.stop({ reason: "new", targetSessionFile: target });
  writeFileSync(
    files.status,
    JSON.stringify({ state: "done", updated_at: "2026-12-07T00:00:01Z" }),
  );
  await after.start([], { reason: "new", previousSessionFile: source });
  const completed = () =>
    reported("worker").filter(
      (event) => event.get("subject") === "worker/alpha/3" && event.get("type") === "worker.done",
    );
  await eventually(() => completed().length === 1);
  assert.equal(completed().length, 1);
});

test("a worker report advances the checkpoint only after mgrd stores it, and is resent in a new session", async (t) => {
  process.env.REX_BLOCK = block(50);
  t.after(() => delete process.env.REX_BLOCK);
  store.db.exec("DELETE FROM events");
  writeFileSync(
    files.status,
    JSON.stringify({
      state: "blocked",
      kind: "question",
      msg: "Which branch?",
      updated_at: "2026-12-07T00:00:00Z",
    }),
  );
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
  t.after(async () => {
    if (!server.listening) await listen();
  });
  const source = join(dir, "worker-retry-source.jsonl");
  const target = join(dir, "worker-retry-target.jsonl");
  writeFileSync(source, JSON.stringify(enabled("alpha")));
  const app = harness(source);
  const next = harness(target);
  t.after(() => next.stop());
  await app.start([]);
  await app.run("on alpha");
  await eventually(() =>
    readFileSync(files.log, "utf8").includes(
      '"block:00000000-0000-0000-0000-000000000003","format"',
    ),
  );
  await eventually(() => checkpointsFor().filter((entry) => entry.report).length === 2);
  const ids = checkpointsFor().flatMap((entry) => (entry.report ? [entry.report.id] : []));
  assert.deepEqual(confirmed(), []);
  assert.deepEqual(reported("worker"), []);
  await app.stop({ reason: "new", targetSessionFile: target });
  await listen();
  const other = harness(join(dir, "different-owner.jsonl"));
  await other.start([enabled("beta")]);
  await other.stop();
  assert.deepEqual(reported("worker"), []);
  await next.start([], { reason: "new", previousSessionFile: source });
  await eventually(() => confirmed().length === 2);
  const events = reported("worker");
  assert.deepEqual(
    events.map((event) => event.get("id")),
    ids,
  );
  assert.deepEqual(
    events.map((event) => [event.get("type"), event.get("owner"), event.get("subject")]),
    [
      ["worker.blocked", "alpha", "worker/alpha/1"],
      ["worker.blocked", "alpha", "worker/alpha/3"],
    ],
  );
  assert.match(String(events[0].get("id")), new RegExp(`^${block(1)}:[0-9a-f]{16}$`));
  assert.doesNotMatch(String(events[0].get("id")), /alpha/);
  assert.match(
    JSON.stringify(events[0].get("data")),
    /Worker 1 .*blocked \(question\).*Which branch/,
  );
  assert.equal(JSON.stringify(events[0].get("data")).includes('"reply"'), false);
});

test("the footer shows the manager name while it is on", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await app.run("on project-2");
  await app.run("off");
  await assert.rejects(app.run("on"), /Use \/manager/);
  await app.run("on alpha");
  await app.stop();
  assert.deepEqual(app.statuses, [
    undefined,
    "manager: alpha",
    "manager: project-2",
    undefined,
    "manager: alpha",
    undefined,
  ]);
});

test("a rename moves the subscription, then this manager's workers, then the session", async () => {
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  assert.equal(store.rules("alpha"), undefined);
  assert.ok(store.rules("beta"));
  assert.deepEqual(renames(), [
    ["--timeout", "8s", "block", "rename", "-s", "worker", block(1), tag("beta", 1, "pi", 5)],
    ["--timeout", "8s", "block", "rename", "-s", "worker", block(3), tag("beta", 3, "codex")],
  ]);
  assert.equal(app.entries().at(-1)?.data, "beta");
  assert.equal(app.names.at(-1), "beta");
  assert.equal(app.statuses.at(-1), "manager: beta");
  assert.match(app.messages.at(-1) ?? "", /Manager is on \(beta\)/);
});

test("when the workers cannot be listed, nothing is renamed", async () => {
  writeFileSync(files.refuse, "view");
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await assert.rejects(app.run("rename beta"), /nothing was renamed: Rex is not running/);
  assert.ok(store.rules("alpha"));
  assert.equal(store.rules("beta"), undefined);
  assert.deepEqual(renames(), []);
  assert.equal(app.entries().at(-1)?.data, "alpha");
  assert.equal(app.statuses.at(-1), "manager: alpha");
});

test("a refused mgrd rename changes nothing and explains how to reconnect", async () => {
  store.setRules("beta", [{ level: "general", filter: { prefix: { source: "" } } }]);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await assert.rejects(app.run("rename beta"), /already has a subscription named beta/);
  await app.run("on gamma");
  store.db.exec("DELETE FROM subscription WHERE name = 'gamma'");
  await assert.rejects(
    app.run("rename delta"),
    /no subscription named gamma\. If an earlier rename already succeeded in mgrd, reconnect with \/manager on delta/,
  );
  assert.deepEqual(renames(), []);
  assert.equal(app.entries().at(-1)?.data, "gamma");
});

test("workers that keep the old label are listed with the command and Rex's reason", async () => {
  writeFileSync(files.refuse, block(3));
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  assert.ok(store.rules("beta"));
  assert.equal(renames().length, 2);
  assert.ok(
    app.messages.some((message) =>
      message.includes(
        `block not found\nrex block rename -s worker ${block(3)} '${tag("beta", 3, "codex")}'`,
      ),
    ),
  );
  assert.equal(app.statuses.at(-1), "manager: beta");
});

test("rename needs manager mode", async () => {
  const app = harness();
  await app.start([]);
  await assert.rejects(app.run("rename beta"), /Turn manager mode on/);
  await assert.rejects(app.run("rename"), /Use \/manager/);
  await app.run("on alpha");
  await assert.rejects(app.run("rename alpha"), /already named alpha/);
  await assert.rejects(app.run("rename Bad/Name"), /lowercase/);
  assert.deepEqual(renames(), []);
  assert.ok(store.rules("alpha"));
});

const calls = () =>
  readFileSync(files.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line): string[] => JSON.parse(line).slice(2));

function managerPanes(entries: [number, string][]) {
  writeFileSync(
    files.sessions,
    JSON.stringify({ sessions: [{ session_id: "worker" }, { session_id: "manager" }] }),
  );
  writeFileSync(
    join(dir, "view-manager.json"),
    JSON.stringify({
      session_id: "manager",
      revision: 1,
      windows: [
        {
          window_id: "window-m",
          label: "managers",
          layers: [
            {
              blocks: entries.map(([n, name]) => ({
                block_id: block(n),
                label: `manager: ${name}`,
                creator_name: "com.superlogical.terminal",
              })),
            },
          ],
        },
      ],
    }),
  );
}

test("this pane's label names the manager while it is on and is restored afterwards", async (t) => {
  process.env.REX_BLOCK = block(50);
  t.after(() => delete process.env.REX_BLOCK);
  writeFileSync(
    files.status,
    JSON.stringify({ state: "working", updated_at: "2026-12-07T00:00:00Z" }),
  );
  writeFileSync(
    files.inspect,
    JSON.stringify({ session_id: "manager", block: { label: "manager: planning notes" } }),
  );
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  await app.run("off");
  await app.run("on gamma");
  app.renameSession("Design review");
  await app.stop();
  const folder = basename(dir);
  assert.deepEqual(app.terminalTitles, [
    `π manager: alpha - ${folder}`,
    `π manager: beta - ${folder}`,
    `π - ${folder}`,
    `π manager: gamma - ${folder}`,
    `π manager: gamma - ${folder}`,
    `π - Design review - ${folder}`,
  ]);
  const labels = calls()
    .filter((args) => args.includes("rename") && args.includes(block(50)))
    .map((args) => args.at(-1));
  assert.deepEqual(labels, [
    "manager: alpha",
    "manager: beta",
    "manager: planning notes",
    "manager: gamma",
    "manager: planning notes",
  ]);
  assert.ok(
    calls().some(
      (args) => args.join(" ") === `block rename -s manager ${block(50)} manager: planning notes`,
    ),
  );
});

test("a restored manager reasserts its title after Pi binds the session", async () => {
  const app = harness();
  await app.start([enabled("alpha")], { reason: "reload" });
  app.discover();
  app.terminalTitles.push(`π - ${basename(dir)}`);
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(app.terminalTitles.at(-1), `π manager: alpha - ${basename(dir)}`);
  await app.stop();
  assert.equal(app.terminalTitles.at(-1), `π - ${basename(dir)}`);
});

test("/manager lists every subscription and pane and jumps to the chosen pane", async () => {
  store.setRules("beta", [{ level: "general", filter: { prefix: { source: "" } } }]);
  store.setRules("manager", [{ level: "general", filter: { prefix: { source: "" } } }]);
  db.prepare("UPDATE subscription SET instructions=? WHERE name=?").run(
    JSON.stringify({ urgent: "Tell the user now." }),
    "beta",
  );
  const added = await fetch(new URL("/events", backend.origin), {
    method: "POST",
    headers: { "Content-Type": "application/cloudevents+json" },
    body: JSON.stringify({ specversion: "1.0", id: "e1", source: "test", type: "t" }),
  });
  assert.equal(added.status, 201);
  managerPanes([
    [50, "alpha"],
    [51, "beta"],
    [52, "beta"],
    [53, "solo"],
    [54, "planning notes"],
  ]);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  let options: string[] = [];
  const titles = app.choose((shown) => {
    options = shown;
    return shown.find((line) => line.startsWith("beta"));
  });
  await app.run("");
  assert.match(titles[0], /Manager is on \(alpha\) in this pane/);
  assert.deepEqual(options, [
    "alpha (this pane) · backlog 1 · no instructions · 1 pane",
    "beta · backlog 1 · instructions set · 2 panes, same name",
    "manager · backlog 1 · no instructions · no pane",
    "solo · no subscription · 1 pane",
  ]);
  assert.match(app.messages.at(-1) ?? "", /2 panes have manager beta on/);
  assert.deepEqual(calls().at(-1), ["block", "focus", "-s", "manager", block(51)]);

  app.choose((shown) => shown.find((line) => line.startsWith("manager")));
  await app.run("");
  assert.match(
    app.messages.at(-1) ?? "",
    /No pane has manager on\. To take it over, run \/manager on manager/,
  );
  assert.deepEqual(calls().filter((args) => args.includes("focus")).length, 1);
});

test("choosing this pane's own row explains a missing label only where a label can exist", async (t) => {
  store.setRules("alpha", [{ level: "general", filter: { prefix: { source: "" } } }]);
  managerPanes([]);
  const plain = harness();
  await plain.start([]);
  await plain.run("on alpha");
  plain.choose((shown) => shown.find((line) => line.startsWith("alpha")));
  await plain.run("");
  assert.match(plain.messages.at(-1) ?? "", /not running in a Rex block, so it has no pane label/);
  await plain.stop();

  asPane(t, 60);
  const pane = harness();
  started.push(pane);
  await pane.start([]);
  await pane.run("on alpha");
  managerPanes([]);
  pane.choose((shown) => shown.find((line) => line.startsWith("alpha")));
  await pane.run("");
  assert.match(pane.messages.at(-1) ?? "", /its label is missing\. Run \/manager on alpha again/);
});

test("/manager without a UI prints the list", async () => {
  const app = harness();
  await app.start([]);
  await app.run("");
  assert.equal(
    app.messages.at(-1),
    "Manager is off in this pane.\nalpha · backlog 0 · no instructions · no pane",
  );
});

test("turning on a name another pane holds warns about the duplicate", async () => {
  managerPanes([[50, "alpha"]]);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  assert.ok(
    app.messages.some((message) => /Another pane already has manager alpha on/.test(message)),
  );
  assert.equal(app.names.at(-1), "alpha");
});

test("renaming to a name another pane holds changes nothing", async () => {
  managerPanes([[50, "beta"]]);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await assert.rejects(
    app.run("rename beta"),
    /Another pane already has manager beta on; nothing was renamed/,
  );
  assert.ok(store.rules("alpha"));
  assert.deepEqual(renames(), []);
  assert.equal(app.statuses.at(-1), "manager: alpha");
});

test("a 404 after an earlier rename lists the commands that move the workers", async () => {
  store.db.exec("DELETE FROM subscription WHERE name = 'alpha'");
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  store.db.exec("DELETE FROM subscription WHERE name = 'alpha'");
  await assert.rejects(app.run("rename beta"), (error: Error) => {
    assert.equal(
      error.message,
      [
        "mgrd has no subscription named alpha. If an earlier rename already succeeded in mgrd, reconnect with /manager on beta, then move its workers to beta:",
        `rex block rename -s worker ${block(1)} '${tag("beta", 1, "pi", 5)}'`,
        `rex block rename -s worker ${block(3)} '${tag("beta", 3, "codex")}'`,
      ].join("\n"),
    );
    return true;
  });
  assert.deepEqual(renames(), []);
});

function asPane(
  t: { after: (fn: () => Promise<void> | void) => void },
  n: number,
  original = "planning",
) {
  process.env.REX_BLOCK = block(n);
  t.after(async () => {
    rmSync(files.refuse, { force: true });
    for (const app of started.splice(0)) await app.stop();
    delete process.env.REX_BLOCK;
  });
  writeFileSync(
    files.inspect,
    JSON.stringify({ session_id: "manager", block: { label: original } }),
  );
}

const started: { stop: () => Promise<void> }[] = [];

const paneLabels = (n: number) =>
  calls()
    .filter((args) => args.includes("rename") && args.includes(block(n)))
    .map((args) => args.at(-1));

test("when Rex cannot list panes, choosing a row does not suggest taking it over", async () => {
  writeFileSync(files.refuse, "view");
  const app = harness();
  await app.start([]);
  app.choose((shown) => shown.find((line) => line.startsWith("alpha")));
  await app.run("");
  assert.match(app.messages.at(-1) ?? "", /Could not check whether a pane has alpha on/);
  assert.ok(!app.messages.some((message) => /take it over/.test(message)));
  assert.ok(!calls().some((args) => args.includes("focus")));
});

test("when Rex cannot list panes, on and rename say the name check was skipped", async () => {
  writeFileSync(files.refuse, "view");
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  assert.ok(
    app.messages.some((message) =>
      /Could not check whether another pane has manager alpha on: Rex is not running/.test(message),
    ),
  );
  await assert.rejects(app.run("rename beta"), /nothing was renamed: Rex is not running/);
  assert.equal(
    app.messages.filter((message) =>
      /Could not check whether another pane has manager beta on/.test(message),
    ).length,
    1,
  );
  assert.ok(store.rules("alpha"));
});

test("an invalid Rex session list skips the name check, and the rename still goes ahead", async () => {
  writeFileSync(files.refuse, "ls");
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  assert.ok(
    app.messages.some((message) =>
      /Could not check whether another pane has manager beta on: Rex sent invalid JSON/.test(
        message,
      ),
    ),
  );
  assert.ok(store.rules("beta"));
  assert.equal(app.entries().at(-1)?.data, "beta");
});

test("a local error while reading valid Rex panes stops the rename before anything changes", async (t) => {
  managerPanes([[50, "beta"]]);
  const app = harness();
  await app.start([]);
  await app.run("on alpha");
  const snapshot = Rex.prototype.snapshot;
  t.mock.method(Rex.prototype, "snapshot", async function (this: Rex): Promise<View> {
    const view = await snapshot.call(this);
    if (this.session !== "manager") return view;
    return {
      ...view,
      windows: view.windows.map((window) => ({
        ...window,
        get layers(): View["windows"][number]["layers"] {
          throw new Error("local pane invariant");
        },
      })),
    };
  });
  await assert.rejects(app.run("rename beta"), /local pane invariant/);
  assert.ok(store.rules("alpha"));
  assert.equal(store.rules("beta"), undefined);
  assert.equal(app.entries().at(-1)?.data, "alpha");
  assert.deepEqual(renames(), []);
});

test("turning the same name on again restores a label Rex refused or lost", async (t) => {
  asPane(t, 50);
  writeFileSync(files.refuse, block(50));
  const app = harness();
  started.push(app);
  await app.start([]);
  await app.run("on alpha");
  assert.ok(app.messages.some((message) => /could not label this pane/.test(message)));
  rmSync(files.refuse);
  const roles = app.roles.length;
  await app.run("on alpha");
  assert.deepEqual(paneLabels(50), ["manager: alpha", "manager: alpha"]);
  assert.equal(app.roles.length, roles + 1);
  assert.equal(app.entries().length, 1);
  await app.run("off");
  assert.deepEqual(paneLabels(50), ["manager: alpha", "manager: alpha", "planning"]);
});

test("a failed restore keeps the original label for the next off or shutdown", async (t) => {
  asPane(t, 50);
  const app = harness();
  started.push(app);
  await app.start([]);
  await app.run("on alpha");
  writeFileSync(files.refuse, block(50));
  await app.run("off");
  rmSync(files.refuse);
  await app.run("off");
  await app.run("on beta");
  writeFileSync(files.refuse, block(50));
  await app.run("off");
  rmSync(files.refuse);
  await app.stop();
  assert.deepEqual(paneLabels(50), [
    "manager: alpha",
    "planning",
    "planning",
    "manager: beta",
    "planning",
    "planning",
  ]);
});

test("a label already carrying the pane prefix is not kept as the original", async (t) => {
  asPane(t, 50, "manager: stale");
  const app = harness();
  started.push(app);
  await app.start([]);
  await app.run("on alpha");
  await app.run("off");
  assert.deepEqual(paneLabels(50), ["manager: alpha", ""]);
});

test("this pane's own label does not count as another pane with the name", async (t) => {
  asPane(t, 50);
  managerPanes([[50, "alpha"]]);
  const app = harness();
  started.push(app);
  await app.start([]);
  await app.run("on alpha");
  assert.ok(!app.messages.some((message) => /Another pane/.test(message)));
  await app.run("off");
});

test("choosing a name held by two panes jumps to the one that is not this pane", async (t) => {
  asPane(t, 51);
  store.setRules("beta", [{ level: "general", filter: { prefix: { source: "" } } }]);
  managerPanes([
    [51, "beta"],
    [52, "beta"],
  ]);
  const app = harness();
  started.push(app);
  await app.start([]);
  app.choose((shown) => shown.find((line) => line.startsWith("beta")));
  await app.run("");
  assert.deepEqual(calls().at(-1), ["block", "focus", "-s", "manager", block(52)]);
});
