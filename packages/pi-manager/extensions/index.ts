import { createHash } from "node:crypto";
import { registerWorkerReply } from "./pi-reply.ts";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Manager, Watcher, type Checkpoint, type Notice } from "./manager.ts";
import { object } from "./replies.ts";
import { blockId, blockPattern, kind, Rex, tabNumber } from "./rex.ts";

const checkpointKey = "pi-manager-checkpoint";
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
      (data.cursor === undefined || typeof data.cursor === "string") &&
      (data.incarnation === undefined || typeof data.incarnation === "string")
    ) {
      result.push({
        blockId: data.blockId,
        signature: data.signature,
        at: data.at,
        cursor: data.cursor,
        incarnation: data.incarnation,
      });
    }
  }
  return result;
}

const managerKey = "pi-manager-enabled";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("role", {
    description: "Launcher-assigned worker identity: worker",
    type: "string",
  });
  registerWorkerReply(pi);
  const worker = () => pi.getFlag("role") === "worker";
  pi.on("before_agent_start", (event) => {
    if (!worker()) return;
    event.systemPromptOptions.promptGuidelines.push(
      "You are a worker, not a manager. Work on the assigned task and report to your manager. Do not dispatch workers.",
    );
  });
  let enabled = false;
  let controls: ReturnType<typeof registerManager> | undefined;

  async function apply(next: boolean, ctx: ExtensionContext) {
    enabled = next;
    const stopping: Promise<unknown>[] = [];
    pi.events.emit("pi-stuff:role", {
      role: next ? "manager" : worker() ? "worker" : undefined,
      waitUntil: (done: Promise<unknown>) => stopping.push(done),
    });
    if (next) {
      const owner = process.env.REX_BLOCK;
      if (owner && blockPattern.test(owner)) {
        controls ??= registerManager(pi, new Manager(new Rex("worker"), owner));
        controls.start(ctx);
      }
    } else {
      if (controls) stopping.push(controls.stop());
    }
    await Promise.all(stopping);
  }

  pi.on("session_start", async (_event, ctx) => {
    const role = pi.getFlag("role");
    if (role !== undefined && role !== "" && role !== "worker")
      throw new Error("Expected --role worker; use /manager on to activate manager mode");
    const entry = ctx.sessionManager
      .getEntries()
      .findLast((entry) => entry.type === "custom" && entry.customType === managerKey);
    await apply(!role && entry?.type === "custom" && entry.data === true, ctx);
  });
  pi.on("session_shutdown", async () => {
    enabled = false;
    await controls?.stop();
  });
  pi.registerCommand("manager", {
    description: "Show manager status or switch this session on/off",
    async handler(args, ctx) {
      const action = args.trim();
      if (action && action !== "on" && action !== "off") throw new Error("Use /manager [on|off]");
      if (action === "on" && (worker() || pi.getFlag("role")))
        throw new Error("Manager mode requires a session without a launcher-assigned role");
      if (action && enabled !== (action === "on")) {
        const next = action === "on";
        pi.appendEntry(managerKey, next);
        await apply(next, ctx);
      }
      ctx.ui.notify(`Manager is ${enabled ? "on" : "off"} in this session.`, "info");
    },
  });
}

function registerManager(pi: ExtensionAPI, manager: Manager) {
  let active: { controller: AbortController; done: Promise<void> } | undefined;
  let pending = Promise.resolve();
  const names = [
    "worker_new",
    "worker_list",
    "worker_send",
    "worker_rename",
    "worker_close",
    "worker_adopt",
    "worker_reply",
  ];
  function requireActive() {
    if (!active) throw new Error("Manager mode is off");
  }
  function mutate<T>(fn: () => Promise<T>) {
    const next = pending.then(() => {
      requireActive();
      return fn();
    });
    pending = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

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
    const signature = createHash("sha256").update(checkpoint.signature).digest("hex").slice(0, 16);
    const revision = reminder ? `${signature}:${checkpoint.at}` : signature;
    let accepted = false;
    pi.events.emit("pi-stuff:eventloop:enqueue", {
      event: {
        id: `worker:${checkpoint.blockId}:${revision}`,
        source: "worker",
        kind: "work",
        content,
      },
      accept: () => {
        accepted = true;
      },
    });
    if (accepted) pi.appendEntry(checkpointKey, checkpoint);
  }

  function start(ctx: ExtensionContext) {
    if (active) return;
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
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names])]);
  }

  async function stop() {
    const previous = active;
    active = undefined;
    if (!previous) return;
    previous.controller.abort();
    pi.setActiveTools(pi.getActiveTools().filter((name) => !names.includes(name)));
    await previous.done;
  }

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
      requireActive();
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
      requireActive();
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
  return { start, stop };
}
