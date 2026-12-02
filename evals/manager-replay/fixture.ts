import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, readFileSync } from "node:fs";
import { inboxEvents } from "./inbox.mjs";
import { Clock } from "./replay.mjs";

export default function fixture(pi: ExtensionAPI) {
  const clock = new Clock();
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
        "Record one intended manager action in the simulated world. Nothing is executed outside the simulation. Use the affected entity name as the target. For multiple targets, use comma-separated names sorted alphabetically. If no action is needed, only acknowledge the event.",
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
      const { at, events, inbox } = JSON.parse(args);
      clock.advance(at);
      const work = inbox
        ? await inboxEvents(join(getAgentDir(), "gh-notif-seen.txt"), inbox)
        : events.map(({ id, content }) => ({ kind: "work", id, content: JSON.stringify(content) }));
      for (const event of work) {
        pi.events.emit("pi-stuff:eventloop:enqueue", {
          event,
          accept() {},
        });
      }
    },
  });
}
