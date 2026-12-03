import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { blockPattern } from "./rex.ts";
import { workerJournal } from "./worker.ts";
import { recordReply, restartDelay, restartLimit } from "./replies.ts";

type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

export function registerWorkerReply(pi: ExtensionAPI) {
  const block = process.env.REX_BLOCK;
  if (!block || !blockPattern.test(block)) return;
  const dir = workerJournal(getAgentDir(), block);
  let previous: string | undefined;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const assistant = (entry: Entry) =>
    entry.type === "message" && entry.message.role === "assistant";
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
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  pi.on("agent_start", (_event, ctx) => {
    cancel();
    previous = lastReply(ctx)?.id;
  });
  pi.on("session_shutdown", cancel);
  pi.on("agent_settled", async (event, ctx) => {
    if (pi.getFlag("role") !== "worker") return;
    if ("aborted" in event && event.aborted === true) {
      failures = 0;
      return;
    }
    const session = ctx.sessionManager.getSessionFile();
    const last = ctx.sessionManager.getBranch().findLast(assistant);
    if (
      session &&
      last?.type === "message" &&
      last.message.role === "assistant" &&
      last.message.stopReason === "error"
    ) {
      failures++;
      const error = (last.message.errorMessage ?? "unknown error").slice(0, 500);
      if (failures >= restartLimit) {
        await recordReply(dir, {
          session,
          entry: last.id,
          outcome: { kind: "blocked", attempts: failures, error },
        });
        failures = 0;
        return;
      }
      const delay = restartDelay(failures);
      await recordReply(dir, {
        session,
        entry: last.id,
        outcome: {
          kind: "transient",
          attempt: failures,
          retryAt: new Date(Date.now() + delay).toISOString(),
          error,
        },
      });
      const resume = () => {
        timer = undefined;
        if (!ctx.isIdle() || ctx.hasPendingMessages() || ctx.ui.getEditorText()?.length) {
          timer = setTimeout(resume, delay);
          timer.unref?.();
          return;
        }
        pi.sendMessage(
          {
            customType: "worker-resume",
            display: true,
            content: `The previous run ended with a provider error (${error}). Continue the assigned task from where it stopped.`,
          },
          { triggerTurn: true },
        );
      };
      timer = setTimeout(resume, delay);
      timer.unref?.();
      return;
    }
    failures = 0;
    const entry = lastReply(ctx);
    if (session && entry && previous !== entry.id)
      await recordReply(dir, { session, entry: entry.id });
  });
}
