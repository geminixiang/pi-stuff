import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync } from "node:fs";
import { Clock } from "./replay.mjs";

const action = Type.Union(
  [
    "flag_cycle",
    "resume_worker",
    "verify_report",
    "report_done",
    "hold_for_user",
    "execute_release",
  ].map((value) => Type.Literal(value)),
);

export default function fixture(pi: ExtensionAPI) {
  const clock = new Clock();
  const log = process.env.PI_REPLAY_LOG!;
  pi.on("session_start", () => pi.events.emit("pi-stuff:rex-role", "manager"));
  pi.registerTool({
    name: "replay_action",
    label: "Record simulated action",
    description:
      "Record one intended manager action in the simulated world. Nothing is executed outside the simulation. For a cycle, use the comma-separated worker names sorted alphabetically as the target. For other actions, use the affected entity name. If no action is needed, only acknowledge the event.",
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
