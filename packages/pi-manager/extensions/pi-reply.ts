import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordReply } from "./replies.ts";

export default function (pi: ExtensionAPI) {
  const dir = process.env.PI_MANAGER_REPLY_DIR;
  if (!dir) return;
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
    if ("aborted" in event && event.aborted === true) return;
    const session = ctx.sessionManager.getSessionFile();
    const entry = lastReply(ctx);
    if (session && entry && previous !== entry.id)
      await recordReply(dir, { session, entry: entry.id });
  });
}
