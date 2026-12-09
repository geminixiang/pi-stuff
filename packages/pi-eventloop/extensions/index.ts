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
  if (state === false) return "mgrd unavailable";
  if (state === "missing")
    return `No mgrd subscription: ${name} receives no events until rules are PUT to /subscriptions/${name}/rules`;
  return `mgrd rejected ack for ${name} (${state.rejected.trim()}); run /manager on ${name} to resume`;
}

export default function eventloop(pi: ExtensionAPI, transport?: Transport) {
  const counts = { general: 0, low: 0 };
  const poll = 100;
  let subscription: AbortController | undefined;
  let rejected = false;
  let running = false;
  let name: string | undefined;
  let ctx: ExtensionContext | undefined;

  function status() {
    const text =
      name && counts.general + counts.low
        ? `events (${name}): ${counts.general} general · ${counts.low} low`
        : undefined;
    ctx?.ui.setStatus("manager-events", text);
  }

  async function deliver(
    events: Pulled[],
    instructions: Instructions,
    signal: AbortSignal,
  ): Promise<Turn | undefined> {
    let turn: Turn | undefined;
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
    return turn;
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
    counts.general = counts.low = 0;
    status();
  });
  pi.on("agent_settled", () => {
    running = false;
  });
}
