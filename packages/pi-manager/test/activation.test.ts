import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import activate from "../extensions/index.ts";
import type { Transport } from "../../pi-eventloop/extensions/mgrd.ts";
import { Rex, tag, type View } from "../extensions/rex.ts";

type Entry = { type: "custom"; customType: string; data: unknown };

const unreachable: Transport = async () => {
  throw new Error("mgrd is not part of this test");
};

function harness(transport = unreachable, rex = new Rex("worker", "/nonexistent/rex")) {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const flags: string[] = [];
  const tools: string[] = [];
  const roles: unknown[] = [];
  const names: unknown[] = [];
  const messages: string[] = [];
  const statuses: (string | undefined)[] = [];
  let entries: Entry[] = [];
  const ctx = {
    sessionManager: { getEntries: () => entries },
    ui: {
      notify: (message: string) => messages.push(message),
      setStatus: (key: string, text: string | undefined) => {
        assert.equal(key, "pi-manager");
        statuses.push(text);
      },
    },
  };
  let command!: (args: string, context: typeof ctx) => Promise<void>;
  events.on("pi-stuff:role", ({ role, name }) => {
    roles.push(role);
    names.push(name);
  });
  activate(
    {
      events,
      on: hooks.on.bind(hooks),
      registerFlag: (name: string) => flags.push(name),
      getFlag: () => undefined,
      registerTool: ({ name }: { name: string }) => tools.push(name),
      registerCommand(name: string, spec: { handler: typeof command }) {
        assert.equal(name, "manager");
        command = spec.handler;
      },
      appendEntry: (customType: string, data: unknown) =>
        entries.push({ type: "custom", customType, data }),
      getActiveTools: () => [],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI,
    transport,
    rex,
  );
  const promptGuidelines: string[] = [];
  return {
    events,
    flags,
    roles,
    names,
    tools,
    messages,
    statuses,
    entries: () => entries,
    run: (args: string) => command(args, ctx),
    stop: async () => {
      for (const handler of hooks.listeners("session_shutdown")) await handler({}, ctx);
    },
    start: async (state: Entry[] = entries) => {
      entries = state;
      for (const handler of hooks.listeners("session_start")) await handler({}, ctx);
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
  await app.run("on");
  await app.run("on");
  assert.equal(app.entries().length, 1);
  assert.deepEqual(app.roles, [undefined, "manager", "manager"]);
  assert.deepEqual(app.names, [undefined, "manager", "manager"]);
  assert.deepEqual(app.tools, []);
  const resumed = harness();
  await resumed.start(app.entries());
  await resumed.run("");
  assert.match(resumed.messages.at(-1)!, /Manager is on/);
  await resumed.run("off");
  assert.deepEqual(resumed.roles, ["manager", undefined]);
  await app.start(resumed.entries());
  await app.run("");
  assert.match(app.messages.at(-1)!, /Manager is off/);
  await app.start([]);
  assert.deepEqual(app.entries(), []);
  assert.equal(app.roles.at(-1), undefined);
  await assert.rejects(app.run("invalid"), /Use \/manager/);
});

test("a name persists on resume, can change in place, and accepts old entries", async (t) => {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
  const app = harness();
  await app.start([{ type: "custom", customType: "pi-manager-enabled", data: true }]);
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
  assert.deepEqual(resumed.names, ["project-2", "manager"]);
});

test("no launch role exists: every session is an ordinary agent until /manager on", async () => {
  const plain = harness();
  await plain.start([]);
  assert.deepEqual(plain.flags, []);
  assert.deepEqual(plain.roles, [undefined]);
  assert.deepEqual(plain.guidelines(), []);
});

test("a watcher failure becomes a queued event, not only a UI notice", async (t) => {
  const saved = { block: process.env.REX_BLOCK, path: process.env.PATH };
  process.env.REX_BLOCK = "block:00000000-0000-0000-0000-000000000001";
  process.env.PATH = "/nonexistent";
  const app = harness();
  const queued: { id: string; content: string }[] = [];
  app.events.on("pi-stuff:eventloop:enqueue", ({ event }) => queued.push(event));
  t.after(async () => {
    await app.run("off");
    process.env.PATH = saved.path;
    if (saved.block === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = saved.block;
  });
  await app.start([]);
  await app.run("on");
  const deadline = Date.now() + 2000;
  while (!queued.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.match(queued[0]?.id ?? "", /^collector:worker:\d+$/);
  assert.match(queued[0].content, /Worker watcher error/);
  assert.ok(app.messages.some((message) => /pi-manager:/.test(message)));
});

function withoutRexBlock(t: { after: (fn: () => void) => void }) {
  const previous = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  t.after(() => {
    if (previous !== undefined) process.env.REX_BLOCK = previous;
  });
}

test("the footer shows the manager name while it is on, including the default", async (t) => {
  withoutRexBlock(t);
  const app = harness();
  await app.start([]);
  await app.run("on");
  await app.run("on project-2");
  await app.run("off");
  await app.run("on");
  await app.stop();
  assert.deepEqual(app.statuses, [
    undefined,
    "manager: manager",
    "manager: project-2",
    undefined,
    "manager: manager",
    undefined,
  ]);
});

const block = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

class Labels extends Rex {
  readonly renamed: [string, string][] = [];
  constructor(
    private readonly labels: string[],
    private readonly broken = new Set<string>(),
  ) {
    super("worker", "/nonexistent/rex");
  }
  override async snapshot(): Promise<View> {
    return {
      session_id: "worker",
      revision: 1,
      windows: this.labels.map((label, i) => ({
        window_id: `window-${i}`,
        label: `${i + 1} task`,
        layers: [
          {
            blocks: [{ block_id: block(i + 1), label, creator_name: "com.superlogical.terminal" }],
          },
        ],
      })),
    };
  }
  override async rename(id: string, label: string) {
    if (this.broken.has(id)) throw new Error("Rex refused");
    this.renamed.push([id, label]);
  }
}

test("a rename moves the subscription, then this manager's workers, then the session", async (t) => {
  withoutRexBlock(t);
  const calls: [string, string, string | undefined][] = [];
  const rex = new Labels([
    tag("alpha", 1, "pi", 5),
    tag("other", 2, "shell"),
    tag("alpha", 3, "codex"),
  ]);
  const app = harness(async (method, path, _signal, body) => {
    calls.push([method, path, body]);
    assert.equal(rex.renamed.length, 0);
    return { status: 204, body: "" };
  }, rex);
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  assert.deepEqual(calls, [["POST", "/subscriptions/alpha/rename", '{"name":"beta"}']]);
  assert.deepEqual(rex.renamed, [
    [block(1), tag("beta", 1, "pi", 5)],
    [block(3), tag("beta", 3, "codex")],
  ]);
  assert.equal(app.entries().at(-1)?.data, "beta");
  assert.deepEqual(app.names.slice(-1), ["beta"]);
  assert.equal(app.statuses.at(-1), "manager: beta");
  assert.match(app.messages.at(-1) ?? "", /Manager is on \(beta\)/);
});

test("a refused mgrd rename changes nothing", async (t) => {
  withoutRexBlock(t);
  const rex = new Labels([tag("alpha", 1, "pi")]);
  for (const [status, message] of [
    [409, /already has a subscription named beta/],
    [404, /no subscription named alpha/],
  ] as const) {
    const app = harness(async () => ({ status, body: "" }), rex);
    await app.start([]);
    await app.run("on alpha");
    await assert.rejects(app.run("rename beta"), message);
    assert.deepEqual(rex.renamed, []);
    assert.equal(app.entries().at(-1)?.data, "alpha");
    assert.equal(app.statuses.at(-1), "manager: alpha");
  }
});

test("workers that keep the old label are listed with the command to fix them", async (t) => {
  withoutRexBlock(t);
  const rex = new Labels([tag("alpha", 1, "pi"), tag("alpha", 2, "shell", 9)], new Set([block(2)]));
  const app = harness(async () => ({ status: 204, body: "" }), rex);
  await app.start([]);
  await app.run("on alpha");
  await app.run("rename beta");
  assert.deepEqual(rex.renamed, [[block(1), tag("beta", 1, "pi")]]);
  assert.ok(
    app.messages.some((message) =>
      message.includes(`rex block rename -s worker ${block(2)} '${tag("beta", 2, "shell", 9)}'`),
    ),
  );
  assert.equal(app.statuses.at(-1), "manager: beta");
});

test("rename needs manager mode and cannot involve the name manager yet", async (t) => {
  withoutRexBlock(t);
  const app = harness();
  await app.start([]);
  await assert.rejects(app.run("rename beta"), /Turn manager mode on/);
  await assert.rejects(app.run("rename"), /Use \/manager/);
  await app.run("on");
  await assert.rejects(
    app.run("rename beta"),
    /local event queue and GitHub inbox belong only to manager/,
  );
  await app.run("on alpha");
  await assert.rejects(app.run("rename manager"), /local event queue/);
  await assert.rejects(app.run("rename alpha"), /already named alpha/);
  await assert.rejects(app.run("rename Bad/Name"), /lowercase/);
  assert.equal(app.entries().at(-1)?.data, "alpha");
});
