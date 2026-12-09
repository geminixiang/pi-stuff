import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, readFileSync } from "node:fs";
import eventloop from "../../packages/pi-eventloop/extensions/index.ts";
import { EventEmitter, once } from "node:events";
import { Clock, replayName } from "./replay.mjs";

export default function fixture(pi: ExtensionAPI) {
  const clock = new Clock();
  const changed = new EventEmitter();
  const batch = new Map<string, { seq: number; level: "urgent"; event: Record<string, unknown> }>();
  let cursor = 0;
  const path = `/subscriptions/${replayName}`;
  eventloop(pi, async (method, target, signal, body) => {
    signal.throwIfAborted();
    if (method === "GET" && target === "/subscriptions")
      return { status: 200, body: JSON.stringify([{ name: replayName, cursor }]) };
    if (method === "GET" && target === `${path}/events`) {
      while (!signal.aborted) {
        const events = [...batch.values()].filter((row) => row.seq > cursor);
        if (events?.length) return { status: 200, body: JSON.stringify({ events }) };
        await once(changed, "tick", { signal });
      }
      signal.throwIfAborted();
    }
    if (method === "POST" && target === `${path}/ack` && body) {
      const data: unknown = JSON.parse(body);
      if (
        data &&
        typeof data === "object" &&
        "seq" in data &&
        typeof data.seq === "number" &&
        Number.isSafeInteger(data.seq) &&
        data.seq > cursor &&
        data.seq <= batch.size
      ) {
        cursor = data.seq;
        return { status: 204, body: "" };
      }
      return { status: 400, body: "" };
    }
    if (method === "GET" && target === `${path}/instructions`) return { status: 200, body: "{}" };
    return { status: 404, body: "" };
  });
  pi.on("session_start", () =>
    pi.events.emit("pi-stuff:role", { role: "manager", name: replayName }),
  );
  pi.registerFlag("replay-actions", {
    description: "Replay action vocabulary file",
    type: "string",
  });
  pi.registerFlag("replay-log", { description: "Replay action log file", type: "string" });
  pi.on("session_start", () => {
    const log = pi.getFlag("replay-log");
    const vocabulary = pi.getFlag("replay-actions");
    if (typeof log !== "string" || typeof vocabulary !== "string")
      throw new Error("Missing replay paths");
    const actions: string[] = JSON.parse(readFileSync(vocabulary, "utf8"));
    const action = Type.Union(actions.map((value) => Type.Literal(value)));
    pi.registerTool({
      name: "replay_action",
      label: "Record simulated action",
      description:
        "Record one intended manager action in the simulated world. Nothing is executed outside the simulation. Use the affected entity name as the target. For multiple targets, use comma-separated names sorted alphabetically. If no action is needed, do not record one.",
      parameters: Type.Object({ action, target: Type.String() }),
      async execute(_id, decision) {
        appendFileSync(log, JSON.stringify({ at: clock.now, ...decision }) + "\n");
        return { content: [{ type: "text", text: "Recorded" }], details: {} };
      },
    });
  });
  pi.registerCommand("replay-tick", {
    description: "Advance the simulated clock and submit fixture events",
    async handler(args) {
      const { at, events } = JSON.parse(args);
      clock.advance(at);
      for (const { id, content } of events) {
        if (batch.has(id)) continue;
        batch.set(id, {
          seq: batch.size + 1,
          level: "urgent",
          event: {
            specversion: "1.0",
            source: "replay",
            type: "replay.work",
            kind: "work",
            id,
            content: JSON.stringify(content),
          },
        });
        changed.emit("tick");
      }
    },
  });
}
