import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  pause,
  subscribe,
  type Availability,
  type Instructions,
  type Pulled,
  type Transport,
  type Turn,
} from "./mgrd.ts";

function mgrdStatus(name: string, state: Availability) {
  if (state === true) return undefined;
  if (state === false) return "· mgrd unavailable";
  if (state === "missing")
    return `· mgrd subscription missing; PUT rules to /subscriptions/${name}/rules to receive events`;
  return `· mgrd rejected ack (${state.rejected.trim()}); run /manager on to resume`;
}

export default function eventloop(pi: ExtensionAPI, transport?: Transport) {
  const counts = { general: 0, low: 0 };
  const poll = 100;
  let subscription: AbortController | undefined;
  let rejected = false;
  let running = false;
  let providerError = false;
  let urgent: { content: string; seen: boolean; finish: (settled: boolean) => void } | undefined;
  let wake: (() => void) | undefined;
  let name: string | undefined;
  let ctx: ExtensionContext | undefined;

  function status() {
    const text =
      name && counts.general + counts.low
        ? `· events ${counts.general} general · ${counts.low} low`
        : undefined;
    ctx?.ui.setStatus("manager-events", text);
  }

  function deferred(signal: AbortSignal) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const resume = () => {
      signal.removeEventListener("abort", resume);
      if (wake === resume) wake = undefined;
      resolve();
    };
    wake = resume;
    signal.addEventListener("abort", resume, { once: true });
    return { retry: promise };
  }

  async function deliver(
    events: Pulled[],
    instructions: Instructions,
    signal: AbortSignal,
  ): Promise<Turn | { retry: Promise<void> } | undefined> {
    let turn: Turn | undefined;
    let outcome: Promise<boolean | { retry: Promise<void> }> | undefined;
    for (const level of ["urgent", "general", "low"] as const) {
      if (signal.aborted) return;
      const batch = events.filter((pulled) => pulled.level === level).map(({ event }) => event);
      if (!batch.length) continue;
      const message = {
        customType: `manager-${level}`,
        display: false,
        content: `${instructions[level] ?? `Level: ${level}`}\n${JSON.stringify(batch)}`,
      };
      if (level === "urgent") {
        while (!running && ctx?.isIdle() !== true) {
          if (signal.aborted) return;
          await pause(poll, signal);
        }
        if (signal.aborted) return;
        turn = { mode: running ? "steer" : "turn", events: batch.length };
        const { promise, resolve } = Promise.withResolvers<boolean | { retry: Promise<void> }>();
        const abort = () => finish(false);
        const finish = (settled: boolean) => {
          signal.removeEventListener("abort", abort);
          const seen = urgent?.seen;
          urgent = undefined;
          resolve(!settled ? false : providerError || !seen ? deferred(signal) : true);
        };
        urgent = { content: message.content, seen: false, finish };
        signal.addEventListener("abort", abort, { once: true });
        outcome = promise;
        pi.sendMessage(message, {
          deliverAs: running ? "steer" : "followUp",
          triggerTurn: true,
        });
      } else {
        pi.sendMessage(message, { deliverAs: "followUp", triggerTurn: false });
        counts[level] += batch.length;
      }
    }
    status();
    const result = await outcome;
    return typeof result === "object" ? result : turn;
  }

  function listen() {
    if (subscription || !ctx || !name) return;
    const current = name;
    subscription = new AbortController();
    void subscribe(
      subscription.signal,
      current,
      deliver,
      (state) => {
        rejected = typeof state === "object";
        ctx?.ui.setStatus("manager-mgrd", mgrdStatus(current, state));
      },
      transport,
    );
  }

  function unlisten() {
    subscription?.abort();
    subscription = undefined;
    rejected = false;
    ctx?.ui.setStatus("manager-mgrd", undefined);
  }

  function stop() {
    unlisten();
    counts.general = counts.low = 0;
    status();
  }

  pi.events.on("pi-stuff:role", (state) => {
    const next =
      state &&
      typeof state === "object" &&
      "role" in state &&
      state.role === "manager" &&
      "name" in state &&
      typeof state.name === "string" &&
      state.name
        ? state.name
        : undefined;
    if (next === name) {
      if (!rejected) return;
      unlisten();
      listen();
      return;
    }
    stop();
    name = next;
    listen();
  });
  pi.on("session_start", (_event, context) => {
    ctx = context;
    listen();
  });
  pi.on("session_shutdown", () => {
    ctx = undefined;
    stop();
  });
  pi.on("agent_start", () => {
    running = true;
    providerError = false;
    counts.general = counts.low = 0;
    status();
  });
  pi.on("agent_end", ({ messages }) => {
    const last = messages.findLast((message) => message.role === "assistant");
    providerError = last?.role === "assistant" && last.stopReason === "error";
    if (
      urgent &&
      messages.some(
        (message) =>
          message.role === "custom" &&
          message.customType === "manager-urgent" &&
          message.content === urgent?.content,
      )
    )
      urgent.seen = true;
  });
  pi.on("agent_settled", () => {
    running = false;
    if (!providerError) wake?.();
    urgent?.finish(true);
  });
  pi.on("input", ({ source }) => {
    if (source !== "extension") wake?.();
  });
}
