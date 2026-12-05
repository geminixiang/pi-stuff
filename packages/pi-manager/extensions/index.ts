import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Manager, Watcher, type Checkpoint, type Notice } from "./manager.ts";
import { object } from "./replies.ts";
import { blockPattern, isManagerName, kind, Rex, tabNumber, tabs, tag, type Tab } from "./rex.ts";
import { http } from "../../pi-eventloop/extensions/mgrd.ts";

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

const managerKey = "pi-manager-enabled";
const statusKey = "pi-manager";
const usage =
  "Use /manager [on [name]|off|rename <name>]; names use lowercase letters, digits and hyphens";
const reserved =
  "The name manager cannot be renamed to or from yet: the local event queue and GitHub inbox belong only to manager, so its GitHub notices and worker reports would silently stop.";

async function renameSubscription(from: string, to: string) {
  const response = await http(
    "POST",
    `/subscriptions/${encodeURIComponent(from)}/rename`,
    AbortSignal.timeout(10_000),
    JSON.stringify({ name: to }),
  );
  if (response.status === 204) return;
  if (response.status === 404)
    throw new Error(
      `mgrd has no subscription named ${from}. If an earlier rename already succeeded in mgrd, reconnect with /manager on ${to}`,
    );
  if (response.status === 409) throw new Error(`mgrd already has a subscription named ${to}`);
  throw new Error(`mgrd answered ${response.status}${response.body ? `: ${response.body}` : ""}`);
}

async function relabel(rex: Rex, owned: Tab[], to: string) {
  const failed: string[] = [];
  for (const tab of owned) {
    const label = tag(to, tab.n, tab.kind, tab.taskId);
    try {
      await rex.rename(tab.blockId, label);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      failed.push(
        `${error.message.replace(/\s+/g, " ")}\nrex block rename -s ${rex.session} ${tab.blockId} '${label}'`,
      );
    }
  }
  return failed;
}

export default function (pi: ExtensionAPI) {
  const rex = new Rex("worker");
  let name: string | undefined;
  let controls: ReturnType<typeof registerManager> | undefined;

  async function apply(next: string | undefined, ctx: ExtensionContext) {
    await controls?.stop();
    name = next;
    ctx.ui.setStatus(statusKey, next ? `manager: ${next}` : undefined);
    const stopping: Promise<unknown>[] = [];
    pi.events.emit("pi-stuff:role", {
      role: next ? "manager" : undefined,
      name: next,
      waitUntil: (done: Promise<unknown>) => stopping.push(done),
    });
    if (next && process.env.REX_BLOCK && blockPattern.test(process.env.REX_BLOCK)) {
      controls ??= registerManager(pi);
      controls.start(ctx, new Manager(rex, next));
    }
    await Promise.all(stopping);
  }

  pi.on("session_start", async (_event, ctx) => {
    const entry = ctx.sessionManager
      .getEntries()
      .findLast((entry) => entry.type === "custom" && entry.customType === managerKey);
    const saved = entry?.type === "custom" ? entry.data : undefined;
    await apply(saved === true ? "manager" : isManagerName(saved) ? saved : undefined, ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    name = undefined;
    ctx.ui.setStatus(statusKey, undefined);
    await controls?.stop();
  });
  pi.registerCommand("manager", {
    description: "Show manager status, switch this session with on [name] or off, or rename it",
    async handler(args, ctx) {
      const [action, requested, ...extra] = args.trim().split(/\s+/);
      if (
        extra.length ||
        (action && action !== "on" && action !== "off" && action !== "rename") ||
        (action === "rename" && requested === undefined) ||
        (requested !== undefined && (action === "off" || !isManagerName(requested)))
      )
        throw new Error(usage);
      if (action === "rename" && requested !== undefined) {
        const from = name;
        if (!from) throw new Error("Turn manager mode on before renaming it");
        if (from === requested) throw new Error(`Manager is already named ${from}`);
        if (from === "manager" || requested === "manager") throw new Error(reserved);
        let owned: Tab[];
        try {
          owned = tabs(await rex.snapshot(), from);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          throw new Error(
            `Could not list the workers owned by ${from}; nothing was renamed: ${error.message}`,
          );
        }
        await renameSubscription(from, requested);
        await controls?.stop();
        try {
          owned = tabs(await rex.snapshot(), from);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
        }
        const failed = await relabel(rex, owned, requested);
        pi.appendEntry(managerKey, requested);
        await apply(requested, ctx);
        if (failed.length)
          ctx.ui.notify(
            `Renamed ${from} to ${requested}, but these workers still belong to ${from}:\n${failed.join("\n")}`,
            "warning",
          );
      } else if (action) {
        const next = action === "on" ? (requested ?? "manager") : undefined;
        if (name !== next) {
          pi.appendEntry(managerKey, next ?? false);
          await apply(next, ctx);
        } else if (next) {
          pi.events.emit("pi-stuff:role", { role: "manager", name: next });
        }
      }
      ctx.ui.notify(
        name ? `Manager is on (${name}) in this session.` : "Manager is off in this session.",
        "info",
      );
    },
  });
}

function registerManager(pi: ExtensionAPI) {
  let active: { manager: Manager; controller: AbortController; done: Promise<void> } | undefined;
  let pending = Promise.resolve();
  const names = ["worker_new", "worker_list", "worker_send", "worker_close", "worker_reply"];
  function requireActive() {
    if (!active) throw new Error("Manager mode is off");
    return active.manager;
  }
  function mutate<T>(fn: (manager: Manager) => Promise<T>) {
    const current = active;
    const next = pending.then(() => {
      if (active !== current) throw new Error("Manager changed before the worker operation");
      return fn(requireActive());
    });
    pending = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function notify(notice: Notice) {
    const { worker, reply, state, kind, reason, checkpoint } = notice;
    const blocked =
      state === "blocked" && (kind === "permission" || kind === "auth" || kind === "question")
        ? ` (${kind})`
        : "";
    const urgent = state === "blocked" || state === "error";
    const summary = (
      urgent && reason
        ? reason
        : reply.text.split("\n").find((line) => line.trim() && !line.startsWith("#"))
    )
      ?.trim()
      .replace(/\s+/g, " ")
      .slice(0, 160);
    const content = `Worker ${worker.n} ${worker.label}: ${state}${blocked}${worker.taskId ? ` · task ${worker.taskId}` : ""}${summary ? ` · ${summary}` : ""} · reply=${reply.source}`;
    const signature = createHash("sha256").update(checkpoint.signature).digest("hex").slice(0, 16);
    let accepted = false;
    pi.events.emit("pi-stuff:eventloop:enqueue", {
      event: {
        id: `worker:${checkpoint.blockId}:${signature}`,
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

  function start(ctx: ExtensionContext, manager: Manager) {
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
          pi.events.emit("pi-stuff:eventloop:enqueue", {
            event: {
              id: `collector:worker:${Date.now()}`,
              source: "worker",
              kind: "work",
              content: `Worker watcher error: ${error}`,
            },
            accept() {},
          });
        }
      },
      checkpoints(ctx),
    );
    active = { manager, controller, done: watcher.run(controller.signal) };
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names])]);
  }

  async function stop() {
    const previous = active;
    active = undefined;
    if (!previous) return;
    previous.controller.abort();
    pi.setActiveTools(pi.getActiveTools().filter((name) => !names.includes(name)));
    await Promise.all([previous.done, pending]);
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
      return mutate(async (manager) => {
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
      return result(await requireActive().list());
    },
  });
  pi.registerTool({
    name: "worker_send",
    label: "Send to worker",
    description: "Send a brief to an owned worker and confirm receipt.",
    parameters: Type.Object({ n: tabNumber, message: Type.String() }),
    async execute(_id, { n, message }, signal) {
      return mutate(async (manager) => {
        signal?.throwIfAborted();
        return result({ n, confirmation: await manager.send(n, message, signal) });
      });
    },
  });
  pi.registerTool({
    name: "worker_close",
    label: "Close worker",
    description: "Close an owned worker's terminal block.",
    parameters: tab,
    async execute(_id, { n }, signal) {
      return mutate(async (manager) => {
        signal?.throwIfAborted();
        return result(await manager.close(n));
      });
    },
  });
  pi.registerTool({
    name: "worker_reply",
    label: "Worker reply",
    description: "Read the latest full reply or a marked Rex terminal fallback.",
    parameters: tab,
    async execute(_id, { n }) {
      const reply = await requireActive().reply(n);
      return { content: text(reply.text), details: { source: reply.source } };
    },
  });
  return { start, stop };
}
