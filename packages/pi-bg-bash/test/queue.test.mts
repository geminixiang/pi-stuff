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
  let preview: string[] | undefined;
  let showQueue: (() => Promise<void>) | undefined;
  const theme = { fg: (color: string, text: string) => `<${color}>${text}` };
  const state = { idle: true };
  const ctx = {
    hasUI,
    isIdle: () => state.idle,
    ui: {
      setStatus() {
        assert.fail("background notifications do not belong in the footer");
      },
      setWidget(
        key: string,
        create: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined,
        options: unknown,
      ) {
        assert.equal(key, "notification-queue");
        assert.equal(options, undefined);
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
    state,
    showQueue: () => showQueue?.(),
    get preview() {
      return preview;
    },
  };
}

const job = (n: number, level: "urgent" | "general" = "general") => ({
  customType: "bg-bash",
  summary: `bg${n} finished`,
  content: `Job ${n} finished: output`,
  details: { id: n },
  level,
});

test("a closed queue refuses a notice so the caller can keep it", () => {
  const x = harness();
  assert.equal(x.enqueue(job(1)), true);
  x.hooks.emit("session_shutdown");
  assert.equal(x.enqueue(job(2)), false);
});

test("routine job completions share one general batch and preview; only a user turn drains it", async () => {
  const x = harness();
  for (let n = 1; n < 7; n++) x.enqueue(job(n));
  assert.equal(x.preview?.length, 6);
  assert.equal(x.preview?.[0], "Background notifications · 6 general");
  assert.match(x.preview?.[1] ?? "", /^<dim>general · bg1 finished · \d+s waiting$/);
  await x.showQueue();
  assert.match(x.shown[0], /bg6 finished/);
  x.hooks.emit("before_agent_start", { messageType: "custom" });
  assert.equal(x.sent.length, 0);
  x.hooks.emit("before_agent_start", { messageType: "user" });
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].options, { deliverAs: "nextTurn" });
  assert.match(
    x.sent[0].message.content,
    /general notifications \(6\).*bg6 finished/s,
  );
  assert.equal(x.preview, undefined);
  x.hooks.emit("session_shutdown");
  assert.equal(x.preview, undefined);
});

test("urgent batches steer during a turn without draining general notifications", async () => {
  const x = harness();
  x.state.idle = false;
  x.hooks.emit("agent_start");
  x.enqueue(job(1, "urgent"));
  x.enqueue(job(2));
  x.enqueue(job(3, "urgent"));
  assert.equal(x.preview?.[0], "Background notifications · 2 urgent · 1 general");
  assert.match(x.preview?.[1] ?? "", /^<warning>urgent · bg1 finished/);
  await wait(40);
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].options, { deliverAs: "steer", triggerTurn: true });
  assert.match(x.sent[0].message.content, /urgent notifications \(2\)/);
  assert.equal(x.preview?.[0], "Background notifications · 1 general");
  x.hooks.emit("session_shutdown");
  assert.equal(x.preview, undefined);
});

test("urgent opens a new turn when the active turn settles before delivery", async () => {
  const x = harness(false);
  x.state.idle = false;
  x.hooks.emit("agent_start");
  x.enqueue(job(1, "urgent"));
  x.hooks.emit("agent_settled");
  await wait(40);
  assert.equal(x.sent.length, 0);
  x.state.idle = true;
  await wait(40);
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].options, { triggerTurn: true });
  x.hooks.emit("session_shutdown");
});
