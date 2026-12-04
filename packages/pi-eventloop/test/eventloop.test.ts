import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import eventloop, { type Event } from "../extensions/index.ts";
import { ack, defer, enqueue, failureLimit, pending, retryDelay } from "../extensions/queue.ts";

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "eventloop-"));
  const file = join(dir, "eventloop.jsonl");
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true });
  });
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const messages: string[] = [];
  let complete = (_ids: string[]) => {};
  const state = { idle: true, waiting: false, draft: "", tools: ["read"] };
  const ctx = {
    hasUI: true,
    isIdle: () => state.idle,
    hasPendingMessages: () => state.waiting,
    ui: { getEditorText: () => state.draft, setStatus: () => {} },
  };
  const pi = {
    events,
    getActiveTools: () => state.tools,
    setActiveTools: (names: string[]) => {
      state.tools = names;
    },
    on: hooks.on.bind(hooks),
    sendMessage: ({ content }: { content: string }) => messages.push(content),
    registerTool: (tool: { execute: (call: string, input: { ids: string[] }) => void }) => {
      complete = (ids) => tool.execute("call", { ids });
    },
  } as unknown as ExtensionAPI;
  eventloop(
    pi,
    (_method, _path, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  );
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
    post,
    complete: (ids: string[]) => complete(ids),
    tick: () => t.mock.timers.tick(100),
  };
}

const work = (id: string): Event => ({ id, kind: "work", content: id });

test("named managers neither read nor write the default manager's queue", (t) => {
  const h = harness(t);
  enqueue(work("default-only"), h.file);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager", name: "project" });
  assert.equal(h.post(work("named-notice")), false);
  assert.deepEqual(h.state.tools, ["read"]);
  h.tick();
  assert.equal(h.messages.length, 0);
  assert.deepEqual(
    pending(h.file).map(({ id }) => id),
    ["default-only"],
  );
  h.events.emit("pi-stuff:role", { role: "manager", name: "manager" });
  assert.equal(h.post(work("default-notice")), true);
  h.tick();
  assert.ok(h.messages[0]?.includes("default-only"));
  assert.ok(h.messages[0]?.includes("default-notice"));
  h.hooks.emit("session_shutdown");
});

test("manager gates intake, serves drafts and queued human turns first, and acknowledges only handled IDs", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  assert.equal(h.post(work("ignored")), false);
  for (let i = 0; i < 6; i++) enqueue(work(`work-${i}`), h.file);
  h.tick();
  assert.equal(h.messages.length, 0);
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.state.draft = "unsent";
  h.tick();
  assert.equal(h.messages.length, 0);
  h.state.draft = "";
  h.state.waiting = true;
  h.tick();
  assert.equal(h.messages.length, 0);
  h.state.waiting = false;
  h.hooks.emit("input", {});
  h.tick();
  assert.equal(h.messages.length, 1);
  assert.ok(h.messages[0].includes("work-4"));
  assert.ok(!h.messages[0].includes("work-5"));
  h.complete(["work-0", "work-5", "unknown"]);
  assert.equal(pending(h.file).length, 6);
  h.hooks.emit("agent_settled", { aborted: false });
  assert.deepEqual(
    pending(h.file).map((row) => row.id),
    ["work-5", "work-1", "work-2", "work-3", "work-4"],
  );
  enqueue(work("work-0"), h.file);
  assert.equal(pending(h.file).length, 5);
});

test("aborted runs remain pending", (t) => {
  const h = harness(t);
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.hooks.emit("session_start", {}, h.ctx);
  assert.equal(h.post(work("one")), true);
  h.tick();
  h.complete(["one"]);
  h.hooks.emit("agent_settled", { aborted: true });
  assert.deepEqual(
    pending(h.file).map((row) => row.id),
    ["one"],
  );
});

test("retry eligibility does not block ready work, and a late ack wins over retry", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.post(work("retry"));
  h.tick();
  h.post(work("ready"));
  h.hooks.emit("agent_settled", { aborted: true });
  assert.deepEqual(
    pending(h.file, Date.now()).map((event) => event.id),
    ["ready"],
  );
  h.tick();
  assert.match(h.messages.at(-1)!, /ready/);
  assert.doesNotMatch(h.messages.at(-1)!, /retry/);
  assert.deepEqual(
    pending(h.file, Date.now() + 1000).map((event) => event.id),
    ["ready", "retry"],
  );
  ack(["retry"], h.file);
  defer(["retry"], Date.now(), h.file);
  assert.deepEqual(
    pending(h.file).map((event) => event.id),
    ["ready"],
  );
});

test("turning off stops dispatch without losing pending work, and on resumes it", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager" });
  assert.deepEqual(h.state.tools, ["read", "eventloop_ack"]);
  h.post(work("retained"));
  h.tick();
  h.events.emit("pi-stuff:role", { role: undefined });
  assert.deepEqual(h.state.tools, ["read"]);
  assert.equal(h.post(work("off")), false);
  h.hooks.emit("agent_settled", { aborted: false });
  h.tick();
  assert.equal(h.messages.length, 1);
  assert.equal(pending(h.file)[0]?.id, "retained");
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.tick();
  assert.equal(h.messages.length, 2);
  h.complete(["retained"]);
  h.hooks.emit("agent_settled", { aborted: false });
  assert.deepEqual(pending(h.file), []);
});

test("worker sessions do not accept background work", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "worker" });
  assert.equal(h.post(work("fallback")), false);
});

test("backlog summaries acknowledge only the represented ready work, after settlement", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager" });
  const github = Array.from({ length: 23 }, (_, i) => ({
    ...work("github:" + i),
    source: "github-notification",
  }));
  for (const event of github) h.post(event);
  h.post({ ...work("other"), source: "other" });
  h.tick();
  const [summary, other] = JSON.parse(h.messages[0].split("\n").at(-1)!);
  assert.equal(summary.source, "github-notification");
  assert.match(summary.content, /23 events/);
  assert.deepEqual(
    JSON.parse(summary.content.split("\n")[1]).map(({ id }: Event) => id),
    github.map(({ id }) => id),
  );
  assert.equal(other.id, "other");
  h.post({ ...work("github:late"), source: "github-notification" });
  h.complete([summary.id, "github:0", "github:late"]);
  h.hooks.emit("agent_settled", { aborted: true });
  assert.equal(pending(h.file).length, 25);
  t.mock.timers.tick(1000);
  const retrySummary = h.messages
    .flatMap((message) => JSON.parse(message.split("\n").at(-1)!))
    .findLast((item) => item.source === "github-notification");
  assert.ok(retrySummary);
  h.complete([summary.id, retrySummary.id]);
  h.hooks.emit("agent_settled", {});
  assert.ok(pending(h.file).every((event) => !github.some(({ id }) => id === event.id)));
});

test("a resent event ID keeps its first delivery, before and after acknowledgement", (t) => {
  const h = harness(t);
  enqueue({ id: "same", kind: "work", content: "first" }, h.file);
  enqueue({ id: "same", kind: "work", content: "second" }, h.file);
  assert.deepEqual(
    pending(h.file).map((event) => event.content),
    ["first"],
  );
  ack(["same"], h.file);
  enqueue({ id: "same", kind: "work", content: "third" }, h.file);
  assert.deepEqual(pending(h.file), []);
  for (const kind of ["card", "micro"])
    assert.throws(
      () => enqueue({ id: kind, kind, content: kind } as unknown as Event, h.file),
      /Expected/,
    );
});

test("unacknowledged work backs off exponentially, then blocks and wakes the manager once", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.post(work("stuck"));
  const delays: number[] = [];
  for (let attempt = 1; attempt <= failureLimit; attempt++) {
    h.tick();
    assert.match(h.messages.at(-1)!, /"stuck"/);
    const settled = Date.now();
    h.hooks.emit("agent_settled", { aborted: false });
    if (attempt === failureLimit) break;
    let waited = 0;
    while (!pending(h.file, Date.now()).length) {
      t.mock.timers.tick(100);
      waited += 100;
    }
    delays.push(Date.now() - settled);
    assert.ok(waited >= retryDelay(attempt) - 100);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000]);
  const left = pending(h.file).map((event) => event.id);
  assert.deepEqual(left, ["blocked:stuck"]);
  h.tick();
  assert.match(h.messages.at(-1)!, /blocked:stuck/);
  assert.match(h.messages.at(-1)!, /5 times/);
  h.complete(["blocked:stuck"]);
  h.hooks.emit("agent_settled", {});
  assert.deepEqual(pending(h.file), []);
  assert.equal(retryDelay(10), 60_000);
});

test("aborted runs back off and block after the failure limit", (t) => {
  const h = harness(t);
  h.hooks.emit("session_start", {}, h.ctx);
  h.events.emit("pi-stuff:role", { role: "manager" });
  h.post(work("interrupted"));
  for (let attempt = 1; attempt <= failureLimit; attempt++) {
    h.tick();
    assert.match(h.messages.at(-1)!, /"interrupted"/);
    h.hooks.emit("agent_settled", { aborted: true });
    if (attempt < failureLimit) {
      assert.deepEqual(pending(h.file, Date.now()), []);
      t.mock.timers.tick(retryDelay(attempt));
    }
  }
  assert.deepEqual(
    pending(h.file).map((event) => event.id),
    ["blocked:interrupted"],
  );
  const delivered = h.messages.length;
  t.mock.timers.tick(10 * 60_000);
  h.tick();
  assert.equal(h.messages.length, delivered + 1);
  assert.doesNotMatch(h.messages.at(-1)!, /"interrupted"/);
});
