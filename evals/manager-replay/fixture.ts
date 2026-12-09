import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, readFileSync } from "node:fs";
import eventloop from "../../packages/pi-eventloop/extensions/index.ts";
import { openStore } from "../../packages/mgrd/src/store.ts";
import { Clock, replayName } from "./replay.mjs";

export default function fixture(pi: ExtensionAPI) {
  const clock = new Clock();
  const store = openStore(":memory:");
  const path = `/subscriptions/${replayName}`;
  store.setRules(replayName, [{ level: "urgent", filter: { prefix: { source: "" } } }]);
  eventloop(pi, async (method, target, signal, body) => {
    signal.throwIfAborted();
    if (method === "GET" && target === "/subscriptions")
      return { status: 200, body: JSON.stringify(store.subscriptions()) };
    if (method === "GET" && target === `${path}/events`) {
      while (!signal.aborted) {
        const events = store.pending(replayName);
        if (events?.length) return { status: 200, body: JSON.stringify({ events }) };
        await store.wait(signal);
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
        store.ack(replayName, data.seq) === "ok"
      )
        return { status: 204, body: "" };
      return { status: 400, body: "" };
    }
    if (method === "GET" && target === `${path}/instructions`) return { status: 200, body: "{}" };
    return { status: 404, body: "" };
  });
  pi.on("session_start", () =>
    pi.events.emit("pi-stuff:role", { role: "manager", name: replayName }),
  );
  pi.on("session_shutdown", () => store.close());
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
        store.add(
          JSON.stringify({
            specversion: "1.0",
            source: "replay",
            type: "replay.work",
            kind: "work",
            id,
            content: JSON.stringify(content),
          }),
        );
      }
    },
  });
}
