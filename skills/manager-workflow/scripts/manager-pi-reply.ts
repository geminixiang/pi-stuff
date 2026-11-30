import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const dir = process.env.MANAGER_REPLY_DIR;
  if (!dir) return;
  let previous: string | undefined;
  let lastStamp = 0n;

  const lastReply = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().findLast((entry) =>
    entry.type === "message" && entry.message.role === "assistant" &&
    entry.message.content.some((part) => part.type === "text" && part.text.trim())
  );

  pi.on("agent_start", (_event, ctx) => {
    previous = lastReply(ctx)?.id;
  });

  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) return;
    const session = ctx.sessionManager.getSessionFile();
    const entry = lastReply(ctx);
    if (!session || !entry || previous === entry.id) return;
    const stamp = BigInt(Date.now()) * 1_000_000n;
    lastStamp = stamp > lastStamp ? stamp : lastStamp + 1n;
    const nonce = randomUUID();
    const temporary = join(dir, nonce);
    writeFileSync(temporary, JSON.stringify({ session, entry: entry.id }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(dir, `${lastStamp}-${nonce}.json`));
  });
}
