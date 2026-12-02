import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { blockPattern } from "./rex.ts";
import { workerJournal } from "./worker.ts";
import { recordReply } from "./replies.ts";

export function registerWorkerReply(pi: ExtensionAPI) {
  const block = process.env.REX_BLOCK;
  if (!block || !blockPattern.test(block)) return;
  const dir = workerJournal(getAgentDir(), block);
  let previous: string | undefined;
  const lastReply = (ctx: ExtensionContext) =>
    ctx.sessionManager
      .getBranch()
      .findLast(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.stopReason !== "aborted" &&
          entry.message.stopReason !== "error" &&
          entry.message.content.some((part) => part.type === "text" && part.text.trim()),
      );
  pi.on("agent_start", (_event, ctx) => {
    previous = lastReply(ctx)?.id;
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (pi.getFlag("role") !== "worker" || ("aborted" in event && event.aborted === true)) return;
    const session = ctx.sessionManager.getSessionFile();
    const entry = lastReply(ctx);
    if (session && entry && previous !== entry.id)
      await recordReply(dir, { session, entry: entry.id });
  });
}
