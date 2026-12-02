import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Manager, Watcher, type Checkpoint, type Notice } from "./manager.ts";
import { object } from "./replies.ts";
import { blockId, blockPattern, kind, Rex, tabNumber } from "./rex.ts";

const checkpointKey = "pi-manager-checkpoint";
const noticeKey = "pi-manager-notice";
const tab = Type.Object({ n: tabNumber });
const text = (value: string) => [{ type: "text" as const, text: value }];
const result = <T>(details: T) => ({ content: text(JSON.stringify(details)), details });

function checkpoints(ctx: ExtensionContext) {
  const result: Checkpoint[] = [];
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== checkpointKey || !object(entry.data))
      continue;
    const data = entry.data;
    if (
      typeof data.blockId === "string" &&
      blockPattern.test(data.blockId) &&
      typeof data.signature === "string" &&
      typeof data.at === "number" &&
      Number.isFinite(data.at) &&
      (data.cursor === undefined || typeof data.cursor === "string")
    ) {
      result.push({
        blockId: data.blockId,
        signature: data.signature,
        at: data.at,
        cursor: data.cursor,
      });
    }
  }
  return result;
}

export default async function (pi: ExtensionAPI) {
  const owner = process.env.REX_BLOCK;
  if (!owner || !blockPattern.test(owner)) return;
  const rex = new Rex(
    process.env.PI_MANAGER_SESSION || "worker",
    process.env.PI_MANAGER_REX || "rex",
  );
  const label = await rex.sessionLabel(owner).catch(() => undefined);
  if (label !== "manager") {
    if (label)
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.promptGuidelines.push(
          "You are a worker, not a manager. Work on the assigned task and report to your manager. Do not load manager-workflow, start manager watchers or auto-approvers, or dispatch workers.",
        );
      });
    return;
  }
  const manager = new Manager(rex, owner);
  let active: { controller: AbortController; done: Promise<void> } | undefined;
  let pending = Promise.resolve();
  function mutate<T>(fn: () => Promise<T>) {
    const next = pending.then(fn);
    pending = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  const urgentDone = process.env.PI_MANAGER_DONE_LEVEL === "urgent";
  const standaloneDigest: string[] = [];

  pi.on("before_agent_start", (event) => {
    if (("messageType" in event && event.messageType !== "user") || standaloneDigest.length === 0)
      return;
    const lines = standaloneDigest.splice(0).map((line) => `- ${line}`);
    pi.sendMessage(
      { customType: noticeKey, content: lines.join("\n"), display: true },
      { deliverAs: "nextTurn" },
    );
  });

  function notify(notice: Notice) {
    const { worker, report, reminder, state, kind, reason, checkpoint } = notice;
    const blocked =
      state === "blocked" && (kind === "permission" || kind === "auth" || kind === "question")
        ? ` (${kind})`
        : "";
    const urgent = state === "blocked" || state === "error";
    const summary = (
      urgent && reason
        ? reason
        : report.text.split("\n").find((line) => line.trim() && !line.startsWith("#"))
    )
      ?.trim()
      .replace(/\s+/g, " ")
      .slice(0, 160);
    const content = `Worker ${worker.n} ${worker.label}: ${reminder ? "still " : ""}${state}${blocked}${worker.taskId ? ` · task ${worker.taskId}` : ""}${summary ? ` · ${summary}` : ""} · report=${report.path} (${report.source})`;
    const details = {
      worker,
      state,
      kind,
      reason,
      reminder,
      path: report.path,
      source: report.source,
    };
    const level = urgent || urgentDone ? "urgent" : "digest";
    const signature = createHash("sha256").update(checkpoint.signature).digest("hex").slice(0, 16);
    const revision = reminder ? `${signature}:${checkpoint.at}` : signature;
    let enqueued = false;
    pi.events?.emit("pi-stuff:eventloop:enqueue", {
      event: { id: `worker:${checkpoint.blockId}:${revision}`, kind: "work", content },
      accept: () => {
        enqueued = true;
      },
    });
    pi.appendEntry(checkpointKey, checkpoint);
    if (enqueued) return;
    let accepted = false;
    pi.events?.emit("pi-stuff:worker-notice", {
      content,
      details,
      level,
      accept: () => {
        accepted = true;
      },
    });
    if (accepted) return;
    if (level === "digest") standaloneDigest.push(content);
    else
      pi.sendMessage(
        { customType: noticeKey, content, display: true, details },
        { deliverAs: "followUp", triggerTurn: true },
      );
  }

  pi.on("session_start", async (_event, ctx) => {
    pi.events?.emit("pi-stuff:rex-role", "manager");
    active?.controller.abort();
    await active?.done;
    const controller = new AbortController();
    let lastWarning: string | undefined;
    const watcher = new Watcher(
      manager,
      (notice) => {
        if (!controller.signal.aborted) {
          lastWarning = undefined;
          notify(notice);
        }
      },
      (error) => {
        if (lastWarning !== error && !controller.signal.aborted) {
          lastWarning = error;
          ctx.ui.notify(`pi-manager: ${error}`, "warning");
        }
      },
      checkpoints(ctx),
    );
    active = { controller, done: watcher.run(controller.signal) };
  });

  pi.on("session_shutdown", async () => {
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    await previous?.done;
  });

  pi.registerTool({
    name: "worker_new",
    label: "New worker",
    description: "Open a worker in a reviewed workspace.",
    parameters: Type.Object({
      n: tabNumber,
      label: Type.String(),
      kind,
      cwd: Type.String(),
      taskId: Type.Optional(tabNumber),
    }),
    async execute(_id, args, signal, _update, ctx) {
      const cwd = isAbsolute(args.cwd) ? args.cwd : resolve(ctx.cwd, args.cwd);
      return mutate(async () => {
        signal?.throwIfAborted();
        return result(await manager.create({ ...args, cwd }));
      });
    },
  });
  pi.registerTool({
    name: "worker_list",
    label: "List workers",
    description: "List workers owned by this manager.",
    parameters: Type.Object({}),
    async execute() {
      return result(await manager.list());
    },
  });
  pi.registerTool({
    name: "worker_send",
    label: "Send to worker",
    description: "Send a brief to an owned worker and confirm receipt.",
    parameters: Type.Object({ n: tabNumber, message: Type.String() }),
    async execute(_id, { n, message }, signal) {
      return mutate(async () => {
        signal?.throwIfAborted();
        return result({ n, confirmation: await manager.send(n, message, signal) });
      });
    },
  });
  pi.registerTool({
    name: "worker_rename",
    label: "Rename worker",
    description: "Rename an owned worker's window.",
    parameters: Type.Object({ n: tabNumber, label: Type.String() }),
    async execute(_id, { n, label }, signal) {
      return mutate(async () => {
        signal?.throwIfAborted();
        return result(await manager.rename(n, label));
      });
    },
  });
  pi.registerTool({
    name: "worker_close",
    label: "Close worker",
    description: "Close an owned worker's terminal block.",
    parameters: tab,
    async execute(_id, { n }, signal) {
      return mutate(async () => {
        signal?.throwIfAborted();
        return result(await manager.close(n));
      });
    },
  });
  pi.registerTool({
    name: "worker_adopt",
    label: "Adopt worker",
    description: "Register a verified legacy terminal without restarting it.",
    parameters: Type.Object({ n: tabNumber, blockId, kind, taskId: Type.Optional(tabNumber) }),
    async execute(_id, args, signal) {
      return mutate(async () => {
        signal?.throwIfAborted();
        return result(await manager.adopt(args));
      });
    },
  });
  pi.registerTool({
    name: "worker_reply",
    label: "Worker reply",
    description: "Read the latest full reply or a marked Rex terminal fallback.",
    parameters: tab,
    async execute(_id, { n }) {
      const { text: reply, ...report } = await manager.reply(n);
      return {
        content: text(
          Buffer.byteLength(reply) > 32_768
            ? `Read the full ${report.source} report: ${report.path}`
            : reply,
        ),
        details: report,
      };
    },
  });
}
