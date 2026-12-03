import { realpath, stat } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  blockPattern,
  managed,
  Rex,
  tabs as owned,
  tag,
  terminalInView,
  type Kind,
  type RexEvent,
  type Status,
  type Tab,
} from "./rex.ts";
import {
  claudeReply,
  codexReply,
  lastReport,
  piReply,
  restartDelay,
  restartLimit,
  saveReport,
  type Reply,
  type Report,
} from "./replies.ts";

export type Worker = Omit<Tab, "windowId"> & { state: string };
export interface Notice {
  worker: Worker;
  state: string;
  kind?: string;
  reason?: string;
  report: Report;
  reminder: boolean;
  checkpoint: Checkpoint;
}
export interface Checkpoint {
  blockId: string;
  signature: string;
  at: number;
}
export type Confirmation = "working" | "queued" | "already_finished";
const reportable = new Set(["done", "blocked", "error"]);
const bootable = new Set(["idle", "done", "error"]);
const alert = 5 * 60_000;
const finalState = (code: number) => (code === 0 ? "done" : "error");
const id = (block: string) => block.slice(6);
const launch: Record<Kind, string[]> = {
  pi: ["pi", "--approve"],
  claude: ["claude", "--dangerously-skip-permissions"],
  codex: ["codex", "--dangerously-bypass-approvals-and-sandbox"],
  agy: ["agy", "--dangerously-skip-permissions"],
  shell: [process.env.SHELL || "/bin/sh"],
};

function unique(tabs: Tab[]) {
  const counts = new Map<number, number>();
  for (const tab of tabs) counts.set(tab.n, (counts.get(tab.n) ?? 0) + 1);
  return tabs.filter((tab) => counts.get(tab.n) === 1);
}

function worker({ windowId: _window, ...tab }: Tab, state: string): Worker {
  return { ...tab, state };
}

export class Manager {
  readonly root: string;
  constructor(
    readonly rex: Rex,
    readonly owner: string,
    private readonly agentDir = getAgentDir(),
  ) {
    if (!blockPattern.test(owner)) throw new Error("A full Rex manager pane ID is required");
    this.root = resolve(agentDir, "manager", id(owner));
  }

  reports(tab: Tab) {
    return join(this.root, "reports", id(tab.blockId));
  }
  async view() {
    return this.rex.snapshot();
  }
  async tabs() {
    return owned(await this.view(), this.owner);
  }

  async tab(n: number) {
    const tabs = (await this.tabs()).filter((tab) => tab.n === n);
    if (tabs.length !== 1) throw new Error(`Tab ${n} is not uniquely owned by this manager`);
    return tabs[0];
  }

  async current(tab: Tab): Promise<Worker> {
    const state = (await this.rex.status(tab.blockId))?.state;
    if (state) return worker(tab, state);
    const exit = await this.rex.exit(tab.blockId);
    return worker(tab, exit === undefined ? "unknown" : finalState(exit));
  }

  async list() {
    return Promise.all(
      unique(await this.tabs())
        .sort((a, b) => a.n - b.n)
        .map(async (tab) => {
          try {
            return await this.current(tab);
          } catch {
            return worker(tab, "unavailable");
          }
        }),
    );
  }

  async create(args: { n: number; label: string; kind: Kind; cwd: string; taskId?: number }) {
    const cwd = await realpath(args.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error("Worker cwd must be a directory");
    if ((await this.tabs()).some((tab) => tab.n === args.n))
      throw new Error(`Tab ${args.n} already exists`);
    const command = launch[args.kind];
    const path = process.env.PATH?.split(delimiter).filter(Boolean) ?? [];
    const windowLabel = this.windowLabel(args.n, args.label);
    const blockId = await this.rex.create(
      windowLabel,
      tag(this.owner, args.n, args.kind, args.taskId),
      {
        cwd,
        command,
        path_prepend: path,
        exit: { on_completion: false },
      },
    );
    const { n, kind, taskId } = args;
    return worker({ n, kind, taskId, label: args.label.trim(), blockId, windowId: "" }, "starting");
  }

  private windowLabel(n: number, label: string) {
    const name = `${n} ${label.trim()}`;
    if (!label.trim() || name.length > 128 || /\p{Cc}/u.test(name))
      throw new Error("Invalid Rex window label");
    return name;
  }

  async adopt(args: { n: number; blockId: string; kind: Kind; taskId?: number }) {
    const view = await this.view();
    if (owned(view, this.owner).some((tab) => tab.n === args.n))
      throw new Error(`Tab ${args.n} already exists`);
    const match = terminalInView(view, args.blockId);
    if (
      !match ||
      args.blockId === this.owner ||
      managed(match.label) ||
      match.label.startsWith("manager:block:")
    ) {
      throw new Error(
        "Provide the full ID of a verified unmanaged legacy terminal in this session",
      );
    }
    await this.rex.label(args.blockId, tag(this.owner, args.n, args.kind, args.taskId));
    return this.current(await this.tab(args.n));
  }

  async rename(n: number, label: string) {
    const tab = await this.tab(n);
    const window = (await this.view()).windows.find((entry) => entry.window_id === tab.windowId);
    if (!window || window.layers.flatMap((layer) => layer.blocks).length !== 1) {
      throw new Error("Refusing to rename a shared window");
    }
    await this.rex.rename(tab.windowId, this.windowLabel(n, label));
    return this.current(await this.tab(n));
  }

  async close(n: number) {
    const tab = await this.tab(n);
    await this.rex.close(tab.blockId);
    return { blockId: tab.blockId };
  }

  async send(n: number, input: string, signal?: AbortSignal): Promise<Confirmation> {
    const tab = await this.tab(n);
    const normalized = input.replace(/\r\n?/g, "\n").trimEnd();
    const msg = tab.kind === "shell" ? normalized : normalized.replace(/[。.]+$/, "").trimEnd();
    if (!msg || /\p{Cc}/u.test(msg.replace(/[\t\n]/g, "")))
      throw new Error("Empty message or terminal control characters");
    const before = await this.rex.status(tab.blockId);
    const busy = tab.kind === "pi" && before?.state === "working";
    if (!before && tab.kind === "shell") {
      await this.rex.write(tab.blockId, `${msg}\r`);
      return "queued";
    }
    if (!before || (!busy && !bootable.has(before.state)))
      throw new Error("Worker is not accepting messages");
    const first = msg.split("\n")[0].trim().slice(0, 30);
    const count = async () => {
      if (!first) return 0;
      const screen = await this.rex.screen(tab.blockId);
      if (!screen.includes("to edit all queued messages")) return 0;
      return screen
        .split("\n")
        .filter((line) =>
          ["Steering:", "Follow-up:"].some((mark) =>
            line.trimStart().startsWith(`${mark} ${first}`),
          ),
        ).length;
    };
    const originalQueue = busy ? await count() : 0;
    if ((await this.tab(n)).blockId !== tab.blockId)
      throw new Error("Worker ownership changed before send");
    signal?.throwIfAborted();
    const since = Date.now();
    await this.rex.write(tab.blockId, `\x1b[200~${msg}\x1b[201~\r`);
    for (let i = 0; i < 30; i++) {
      await wait(300, undefined, { signal });
      const now = await this.rex.status(tab.blockId);
      const advanced =
        now && now.updated_at !== before.updated_at && Date.parse(now.updated_at) >= since;
      if (!busy && advanced && now.state === "working") return "working";
      if (busy && (await count()) > originalQueue) return "queued";
      if (!now && (await this.rex.exit(tab.blockId)) !== undefined) return "already_finished";
      if (advanced && now.state === "blocked")
        throw new Error("Worker blocked after send; inspect before retrying");
      if (advanced && (now.state === "done" || now.state === "error")) {
        if (tab.kind !== "pi") return "already_finished";
        const user = await piReply(await this.rex.resume(tab.blockId), now.owner, {
          role: "user",
          since,
        });
        if (user === msg) return "already_finished";
      }
    }
    throw new Error("Send not confirmed; inspect the worker before retrying");
  }

  async resolveReply(tab: Tab, status?: Status): Promise<Reply & { failed?: boolean }> {
    if (tab.kind === "pi") {
      const text = await piReply(await this.rex.resume(tab.blockId), status?.owner, {
        until: status ? Date.parse(status.updated_at) : undefined,
      });
      if (text) return { text, source: "pi-transcript" };
    } else if (tab.kind === "claude") {
      const reply = await claudeReply(await this.rex.resume(tab.blockId), status?.owner);
      if (reply) return { text: reply.text, source: "claude-transcript", failed: reply.error };
    } else if (tab.kind === "codex") {
      const child = await this.rex.child(tab.blockId);
      const since = child && (await this.rex.started(child.pid));
      const text = child && since !== undefined && (await codexReply(child.cwd, since));
      if (text) return { text, source: "codex-rollout" };
    }
    try {
      const text = await this.rex.format(tab.blockId);
      return {
        text: `[Rex terminal fallback — no transcript for this worker]\n\n${text}`,
        source: "terminal",
      };
    } catch {
      return { text: "[Worker reply unavailable]", source: "unavailable" };
    }
  }

  async reply(n: number) {
    const tab = await this.tab(n);
    const previous = await lastReport(this.reports(tab));
    const resolved = await this.resolveReply(tab);
    if (previous?.text.trimEnd() === resolved.text.trimEnd() && previous.source === resolved.source)
      return previous;
    if (
      previous &&
      (resolved.source === "terminal" || resolved.source === "unavailable") &&
      previous.source !== "terminal" &&
      previous.source !== "unavailable"
    )
      return previous;
    return saveReport(this.reports(tab), resolved, new Date().toISOString());
  }
}

function signature(status: Status) {
  return JSON.stringify([status.state, status.kind, status.msg, status.updated_at]);
}

export class Watcher {
  private tabs = new Map<string, Tab>();
  private clock: NodeJS.Timeout | undefined;
  private queue = Promise.resolve();
  private revision = -1;
  private statuses = new Map<string, Status>();
  private exited = new Set<string>();
  private blocked = new Map<string, number>();
  private saved = new Map<string, Checkpoint>();
  private failures = new Map<string, { owner?: number; count: number }>();
  private resumes = new Map<string, NodeJS.Timeout>();
  private signal?: AbortSignal;

  constructor(
    private manager: Manager,
    private emit: (notice: Notice) => void,
    private warn: (msg: string) => void,
    checkpoints: Checkpoint[] = [],
    private readonly realert = alert,
  ) {
    for (const entry of checkpoints) this.saved.set(entry.blockId, entry);
  }

  private add(fn: () => Promise<void>) {
    const result = this.queue.then(fn);
    this.queue = result.catch((error: unknown) =>
      this.warn(error instanceof Error ? error.message : "Worker watcher failed"),
    );
    return this.queue;
  }

  private schedule(signal: AbortSignal) {
    clearTimeout(this.clock);
    if (signal.aborted || !this.blocked.size) return;
    const deadline = Math.min(...this.blocked.values());
    this.clock = setTimeout(
      () => {
        void this.add(async () => {
          if (signal.aborted) return;
          for (const [block, deadline] of this.blocked) {
            if (deadline > Date.now()) continue;
            const status = this.statuses.get(block);
            if (status?.state === "blocked") await this.report(block, status, true);
            this.blocked.set(block, Date.now() + this.realert);
          }
          this.schedule(signal);
        });
      },
      Math.max(0, deadline - Date.now()),
    );
    this.clock.unref();
  }

  private async refresh(reconcile: boolean) {
    const view = await this.manager.view();
    if (!reconcile && view.revision <= this.revision) return;
    this.revision = view.revision;
    const previous = this.tabs;
    this.tabs = new Map(unique(owned(view, this.manager.owner)).map((tab) => [tab.blockId, tab]));
    for (const block of previous.keys()) {
      if (this.tabs.has(block)) continue;
      this.statuses.delete(block);
      this.blocked.delete(block);
      this.exited.delete(block);
    }
    if (!reconcile) return;
    for (const block of this.tabs.keys()) {
      const status = await this.manager.rex.status(block);
      const exit = status ? undefined : await this.manager.rex.exit(block);
      const previous = this.statuses.get(block);
      const saved = this.saved.get(block);
      if (status && (previous || saved || status.state === "blocked"))
        await this.transition(block, status);
      else if (status) this.statuses.set(block, status);
      if (exit !== undefined) {
        if (previous && !this.exited.has(block)) await this.exit(block, exit);
        else this.exited.add(block);
      }
      if (!status) {
        this.statuses.delete(block);
        this.blocked.delete(block);
      }
    }
  }

  private resume(block: string, status: Status, delay: number) {
    clearTimeout(this.resumes.get(block));
    const timer = setTimeout(() => {
      this.resumes.delete(block);
      const tab = this.tabs.get(block);
      const now = this.statuses.get(block);
      if (this.signal?.aborted || !tab || now?.updated_at !== status.updated_at) return;
      this.manager
        .send(tab.n, "continue", this.signal)
        .catch((error: unknown) =>
          this.warn(error instanceof Error ? error.message : "Worker continue failed"),
        );
    }, delay);
    timer.unref();
    this.resumes.set(block, timer);
  }

  private async report(block: string, status: Status, reminder = false, alive = true) {
    const tab = unique(await this.manager.tabs()).find((entry) => entry.blockId === block);
    if (!tab) return;
    const { failed, ...reply } = await this.manager.resolveReply(tab, status);
    const checkpoint = { blockId: block, signature: signature(status), at: Date.now() };
    this.saved.set(block, checkpoint);
    let state = status.state;
    let kind = status.kind;
    let reason = status.msg;
    if (alive && !reminder && (state === "error" || (state === "done" && failed))) {
      const owner = status.owner?.pid;
      const previous = this.failures.get(block);
      const count = previous && previous.owner === owner ? previous.count + 1 : 1;
      this.failures.set(block, { owner, count });
      if (count < restartLimit) return this.resume(block, status, restartDelay(count));
      this.failures.delete(block);
      state = "blocked";
      kind = "restart_limit";
      reason = `Run failed ${count} consecutive times; automatic continue stopped and the task is not finished. It needs a decision before it continues. Last error: ${status.msg ?? reply.text.split("\n")[0]}`;
    } else if (state === "done") this.failures.delete(block);
    const report = await saveReport(this.manager.reports(tab), reply, status.updated_at);
    this.emit({ worker: worker(tab, state), state, kind, reason, reminder, report, checkpoint });
  }

  private async transition(block: string, status: Status) {
    const old = this.statuses.get(block);
    if (old && Date.parse(status.updated_at) < Date.parse(old.updated_at)) return;
    this.statuses.set(block, status);
    if (status.state !== "blocked") this.blocked.delete(block);
    if (!reportable.has(status.state)) return;
    const saved = this.saved.get(block);
    if (
      old?.state === status.state &&
      (status.state !== "blocked" || (old.kind === status.kind && old.msg === status.msg))
    )
      return;
    if (saved?.signature !== signature(status)) await this.report(block, status);
    if (status.state === "blocked")
      this.blocked.set(block, (this.saved.get(block)?.at ?? Date.now()) + this.realert);
  }

  private async exit(block: string, code: number) {
    if (this.exited.has(block)) return;
    this.exited.add(block);
    this.blocked.delete(block);
    const state = finalState(code);
    if (this.statuses.get(block)?.state === state) return;
    await this.report(
      block,
      { state, msg: `child exited (${code})`, updated_at: new Date().toISOString() },
      false,
      false,
    );
  }

  private async event(event: RexEvent) {
    if (event.type === "view") {
      if (event.revision > this.revision) await this.refresh(false);
      return;
    }
    if (!this.tabs.has(event.block)) return;
    if (event.type === "status") {
      this.exited.delete(event.block);
      await this.transition(event.block, event.record);
    } else if (event.type === "removed") {
      this.blocked.delete(event.block);
      if (event.reason !== "child_exited") this.statuses.delete(event.block);
    } else if (event.type === "exit") await this.exit(event.block, event.code);
  }

  async run(signal: AbortSignal) {
    this.signal = signal;
    try {
      while (!signal.aborted) {
        try {
          const source = this.manager.rex.events(signal);
          const first = source.next();
          void first.catch(() => undefined);
          try {
            await this.add(() => this.refresh(true));
            this.schedule(signal);
            let event = await first;
            while (!signal.aborted && !event.done) {
              const value = event.value;
              await this.add(() => this.event(value));
              this.schedule(signal);
              event = await source.next();
            }
          } finally {
            await source.return(undefined);
          }
        } catch (error) {
          if (signal.aborted) break;
          this.warn(error instanceof Error ? error.message : "Rex watcher disconnected");
          await wait(1000, undefined, { signal }).catch(() => undefined);
        }
      }
    } finally {
      clearTimeout(this.clock);
      for (const timer of this.resumes.values()) clearTimeout(timer);
      this.resumes.clear();
    }
  }
}
