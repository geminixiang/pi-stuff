import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, readFileSync } from "node:fs";
import { Clock } from "./replay.mjs";

export default function fixture(pi: ExtensionAPI) {
  const clock = new Clock();
  const log = process.env.PI_REPLAY_LOG!;
  const actions: string[] = JSON.parse(readFileSync(process.env.PI_REPLAY_ACTIONS!, "utf8"));
  const action = Type.Union(actions.map((value) => Type.Literal(value)));
  pi.on("session_start", () => pi.events.emit("pi-stuff:rex-role", "manager"));
  pi.registerTool({
    name: "replay_action",
    label: "Record simulated action",
    description:
      "Record one intended manager action in the simulated world. Nothing is executed outside the simulation. Use the affected entity name as the target. For multiple targets, use comma-separated names sorted alphabetically. If no action is needed, only acknowledge the event.",
    parameters: Type.Object({ action, target: Type.String() }),
    async execute(_id, decision) {
      appendFileSync(log, JSON.stringify({ at: clock.now, ...decision }) + "\n");
      return { content: [{ type: "text", text: "Recorded" }], details: {} };
    },
  });
  pi.registerCommand("replay-tick", {
    description: "Advance the simulated clock and submit fixture events",
    async handler(args) {
      const { at, events } = JSON.parse(args);
      clock.advance(at);
      for (const { id, content } of events) {
        pi.events.emit("pi-stuff:eventloop:enqueue", {
          event: { kind: "work", id, content: JSON.stringify(content) },
          accept() {},
        });
      }
    },
  });
}
