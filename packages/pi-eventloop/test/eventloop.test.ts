import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import eventloop, { type Event } from "../extensions/index.ts";
import { enqueue, pending } from "../extensions/queue.mjs";

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "eventloop-"));
  const file = join(dir, "events.jsonl");
  const saved = process.env.PI_EVENTLOOP_QUEUE;
  process.env.PI_EVENTLOOP_QUEUE = file;
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  t.after(() => {
    if (saved === undefined) delete process.env.PI_EVENTLOOP_QUEUE;
    else process.env.PI_EVENTLOOP_QUEUE = saved;
    rmSync(dir, { recursive: true });
  });
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const messages: string[] = [];
  const widgets: string[][] = [];
  let complete = (_ids: string[]) => {};
  const state = { idle: true, waiting: false, draft: "" };
  const ctx = {
    hasUI: true,
    isIdle: () => state.idle,
    hasPendingMessages: () => state.waiting,
    ui: {
      getEditorText: () => state.draft,
      setWidget: (_name: string, lines: string[]) => widgets.push(lines),
    },
  };
  const pi = {
    events,
    on: hooks.on.bind(hooks),
    sendMessage: ({ content }: { content: string }) => messages.push(content),
    registerTool: (tool: { execute: (call: string, input: { ids: string[] }) => void }) => {
      complete = (ids) => tool.execute("call", { ids });
    },
  } as unknown as ExtensionAPI;
  eventloop(pi);
  const post = (event: Event) => {
    let accepted = false;
    events.emit("pi-stuff:eventloop:enqueue", {
      event,
      accept: () => {
        accepted = true;
      },
    });
    return accepted;
  };
  return {
    file,
    hooks,
    events,
    ctx,
    state,
    messages,
    widgets,
    post,
    complete: (ids: string[]) => complete(ids),
    tick: () => t.mock.timers.tick(100),
  };
}

const work = (id: string): Event => ({ id, kind: "work", content: id });

test("manager gates intake, serves drafts and queued human turns first, and acknowledges only handled IDs", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  assert.equal(h.post(work("ignored")), false);
  for (let i = 0; i < 6; i++) enqueue(work(`work-${i}`), h.file);
  enqueue({ id: "card", kind: "card", content: "A card" }, h.file);
  h.tick();
  assert.equal(h.messages.length, 0);
  h.events.emit("pi-stuff:rex-role", "manager");
  h.state.draft = "unsent";
  h.tick();
  assert.equal(h.widgets.length, 0);
  h.state.draft = "";
  h.state.waiting = true;
  h.tick();
  assert.equal(h.messages.length, 0);
  h.state.waiting = false;
  h.hooks.emit("input", {});
  h.tick();
  assert.deepEqual(h.widgets, [["A card"]]);
  assert.equal(h.messages.length, 1);
  assert.ok(h.messages[0].includes("work-4"));
  assert.ok(!h.messages[0].includes("work-5") && !h.messages[0].includes("A card"));
  h.complete(["work-0", "work-5", "unknown"]);
  assert.equal(pending(h.file).length, 6);
  h.hooks.emit("agent_settled", { aborted: false });
  assert.deepEqual(
    pending(h.file).map((row) => row.id),
    ["work-1", "work-2", "work-3", "work-4", "work-5"],
  );
  enqueue(work("work-0"), h.file);
  assert.equal(pending(h.file).length, 5);
});

test("aborted runs remain pending, and microtasks yield to older work after the cap", (t) => {
  const h = harness(t);
  h.events.emit("pi-stuff:rex-role", "manager");
  h.hooks.emit("session_start", {}, h.ctx);
  assert.equal(h.post(work("one")), true);
  h.tick();
  h.complete(["one"]);
  h.hooks.emit("agent_settled", { aborted: true });
  assert.deepEqual(
    pending(h.file).map((row) => row.id),
    ["one"],
  );
  t.mock.timers.tick(1000);
  h.post(work("older"));
  const ran: string[] = [];
  h.events.on("pi-stuff:eventloop:microtask", (event: Event) => {
    ran.push(event.id);
    h.post({ kind: "micro", id: `micro-${ran.length}`, content: "next" });
  });
  h.post({ kind: "micro", id: "micro-0", content: "first" });
  h.complete(["one"]);
  h.hooks.emit("agent_settled", { aborted: false });
  assert.deepEqual(ran, ["micro-0", "micro-1", "micro-2"]);
  assert.deepEqual(
    pending(h.file).map((row) => row.id),
    ["older", "micro-3"],
  );
  h.tick();
  assert.match(h.messages.at(-1)!, /older/);
});

test("opt-out does not accept notifications", (t) => {
  const original = process.env.PI_EVENTLOOP_DISABLED;
  process.env.PI_EVENTLOOP_DISABLED = "1";
  t.after(() => {
    if (original === undefined) delete process.env.PI_EVENTLOOP_DISABLED;
    else process.env.PI_EVENTLOOP_DISABLED = original;
  });
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:rex-role", "manager");
  assert.equal(h.post(work("fallback")), false);
});
