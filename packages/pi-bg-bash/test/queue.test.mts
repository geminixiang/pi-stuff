import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createQueue } from "../extensions/queue.ts";

function harness(hasUI = true) {
  const hooks = new EventEmitter();
  const events = new EventEmitter();
  const sent: { message: { content: string }; options: unknown }[] = [];
  const shown: string[] = [];
  let status: string | undefined;
  let preview: string[] | undefined;
  let showQueue: (() => Promise<void>) | undefined;
  const theme = { fg: (color: string, text: string) => `<${color}>${text}` };
  const ctx = {
    hasUI,
    ui: {
      setStatus(_key: string, value: string | undefined) {
        status = value;
      },
      setWidget(
        _key: string,
        create: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined,
        options: unknown,
      ) {
        if (create) assert.deepEqual(options, { placement: "belowEditor" });
        preview = create?.(undefined, theme).render(120);
      },
      notify: (text: string) => shown.push(text),
    },
  };
  const pi = {
    events,
    on: hooks.on.bind(hooks),
    sendMessage: (message: { content: string }, options: unknown) =>
      sent.push({ message, options }),
    registerMessageRenderer() {},
    registerCommand(
      name: string,
      command: { handler(args: string, context: unknown): Promise<void> },
    ) {
      assert.equal(name, "queue");
      showQueue = () => command.handler("", ctx);
    },
  };
  const enqueue = createQueue(pi as unknown as ExtensionAPI, 10);
  hooks.emit("session_start", {}, ctx);
  return {
    hooks,
    events,
    enqueue,
    sent,
    shown,
    showQueue: () => showQueue?.(),
    get status() {
      return status;
    },
    get preview() {
      return preview;
    },
  };
}

const job = (
  n: number,
  level: "urgent" | "digest" | "steer" = "digest",
  canSteer?: () => boolean,
) => ({
  customType: "bg-bash",
  summary: `Job ${n} finished`,
  content: `Job ${n} finished: output`,
  details: { id: n },
  level,
  canSteer,
});

test("an accepting event loop takes delivery without also adding a digest or wake", () => {
  const x = harness();
  const received: unknown[] = [];
  x.events.on("pi-stuff:eventloop:enqueue", ({ event, accept }) => {
    received.push(event);
    accept();
  });
  x.enqueue({ ...job(1, "urgent"), eventId: "bg:one" });
  x.hooks.emit("before_agent_start", { messageType: "user" });
  assert.deepEqual(received, [{ id: "bg:one", kind: "work", content: "Job 1 finished: output" }]);
  assert.equal(x.status, "urgent 0 · digest 0 · steer 0");
  assert.equal(x.sent.length, 0);
  x.hooks.emit("session_shutdown");
});

test("workers and jobs share one digest and preview; only a user turn drains it", async () => {
  const x = harness();
  for (let n = 1; n < 7; n++) x.enqueue(job(n));
  let accepted = false;
  x.events.emit("pi-stuff:worker-notice", {
    content: "Worker 10 docs: done · task 5 · ready · report=report.md",
    details: { path: "report.md" },
    level: "digest",
    accept: () => {
      accepted = true;
    },
  });
  assert.ok(accepted);
  assert.equal(x.status, "urgent 0 · digest 7 · steer 0");
  assert.equal(x.preview?.length, 5);
  assert.match(x.preview?.[0] ?? "", /^<dim>digest · Job 1 finished · \d+s waiting$/);
  await x.showQueue();
  assert.match(x.shown[0], /Worker 10 docs: done · task 5 · ready/);
  x.hooks.emit("before_agent_start", { messageType: "custom" });
  assert.equal(x.sent.length, 0);
  x.hooks.emit("before_agent_start", { messageType: "user" });
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].options, { deliverAs: "nextTurn" });
  assert.match(
    x.sent[0].message.content,
    /digest notifications \(7\).*Job 6 finished.*Worker 10.*report\.md/s,
  );
  assert.equal(x.preview, undefined);
  assert.equal(x.status, "urgent 0 · digest 0 · steer 0");
  x.hooks.emit("session_shutdown");
  assert.equal(x.status, undefined);
});

test("urgent batches wake Pi once and a stale steer falls back to digest", async () => {
  const x = harness(false);
  let waiting = true;
  x.enqueue(job(1, "urgent"));
  x.enqueue(job(2, "urgent"));
  x.enqueue(job(3, "steer", () => true));
  x.enqueue(job(4, "steer", () => waiting));
  waiting = false;
  await wait(40);
  assert.deepEqual(
    x.sent.map((s) => s.options),
    [
      { deliverAs: "steer", triggerTurn: true },
      { deliverAs: "followUp", triggerTurn: true },
    ],
  );
  assert.match(x.sent[1].message.content, /urgent notifications \(2\)/);
  x.hooks.emit("before_agent_start", { messageType: "user" });
  assert.deepEqual(x.sent[2].options, { deliverAs: "nextTurn" });
  assert.match(x.sent[2].message.content, /Job 4 finished/);
  assert.equal(x.status, undefined);
  x.hooks.emit("session_shutdown");
});

test("an awaited completion still wakes Pi if the run settles during batching", async () => {
  const x = harness(false);
  let busy = true;
  x.enqueue({ ...job(1, "steer", () => busy), wakeIfIdle: true });
  busy = false;
  await wait(40);
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
  x.hooks.emit("session_shutdown");
});
