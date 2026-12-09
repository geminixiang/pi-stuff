import { realpath, stat } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { delimiter } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  isManagerName,
  Rex,
  tabs,
  tag,
  type Kind,
  type RexEvent,
  type Status,
  type Tab,
} from "./rex.ts";
import {
  fromJournal,
  journalNames,
  piErrors,
  piReply,
  type PiError,
  type Reply,
} from "./replies.ts";
import { launchCommand, lineWorker, workerJournal } from "./worker.ts";

export type Worker = Omit<Tab, "windowId"> & { state: string };
export interface Notice {
  worker: Worker;
  state: string;
  kind?: string;
  reason?: string;
  errors?: PiError[];
  reply: Reply;
  checkpoint: Checkpoint;
}
export interface Checkpoint {
  blockId: string;
  signature: string;
  at: number;
  cursor?: string;
  previousBlockId?: string;
}
export type Confirmation = "working" | "queued" | "already_finished";
const reportable = new Set(["done", "blocked", "error"]);
const bootable = new Set(["idle", "done", "error"]);
const finalState = (code: number) => (code === 0 ? "done" : "error");

function unique(tabs: Tab[]) {
  const counts = new Map<number, number>();
  for (const tab of tabs) counts.set(tab.n, (counts.get(tab.n) ?? 0) + 1);
  return tabs.filter((tab) => counts.get(tab.n) === 1);
}

function worker({ windowId: _window, ...tab }: Tab, state: string): Worker {
  return { ...tab, state };
}

export class Manager {
  constructor(
    readonly rex: Rex,
    readonly owner: string,
    private readonly agentDir = getAgentDir(),
  ) {
    if (!isManagerName(owner)) throw new Error("A valid manager name is required");
  }

  journal(tab: Tab) {
    return workerJournal(this.agentDir, tab.blockId);
  }
  async view() {
    return this.rex.snapshot();
  }
  async tabs() {
    return tabs(await this.view(), this.owner);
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

  async create(args: {
    n: number;
    label: string;
    kind: Kind;
    cwd: string;
    taskId?: number;
    model?: string;
  }) {
    const cwd = await realpath(args.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error("Worker cwd must be a directory");
    const view = await this.view();
    if (
      tabs(view).some((tab) => tab.n === args.n) ||
      view.windows.some((window) => window.label.startsWith(`${args.n} `))
    )
      throw new Error(`Tab ${args.n} already exists`);
    const command = launchCommand(args.kind, cwd, this.agentDir, args.model);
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
    return {
      ...worker({ n, kind, taskId, label: args.label.trim(), blockId, windowId: "" }, "starting"),
      cwd,
    };
  }

  private windowLabel(n: number, label: string) {
    const name = `${n} ${label.trim()}`;
    if (!label.trim() || name.length > 128 || /\p{Cc}/u.test(name))
      throw new Error("Invalid Rex window label");
    return name;
  }

  async switchModel(n: number, model: string, cwd?: string, expectedBlock?: string) {
    const original = await this.tab(n);
    if (expectedBlock !== undefined && original.blockId !== expectedBlock) return;
    if (
      original.kind !== "pi" ||
      !bootable.has((await this.rex.status(original.blockId))?.state ?? "")
    )
      return;
    const resume = (await this.rex.resume(original.blockId)).find(
      (entry) => entry.command[0] === "pi" && entry.command[1] === "--session",
    );
    const session = resume?.command[2];
    if (!session || session.startsWith("-"))
      throw new Error(`Worker ${n} has no resumable Pi session`);
    const workingDirectory =
      cwd ?? resume.cwd ?? (await this.rex.workingDirectory(original.blockId, resume.owner.pid));
    if (!workingDirectory) throw new Error(`Worker ${n} has no recorded working directory`);
    const tab = await this.tab(n);
    if (
      tab.blockId !== original.blockId ||
      tab.kind !== "pi" ||
      !bootable.has((await this.rex.status(tab.blockId))?.state ?? "")
    )
      return;
    const path = process.env.PATH?.split(delimiter).filter(Boolean) ?? [];
    const windowLabel = this.windowLabel(n, tab.label);
    await this.rex.close(tab.blockId);
    const windowId = (await this.view()).windows.find(
      (window) => window.window_id === tab.windowId,
    )?.window_id;
    const blockId = await this.rex.create(
      windowLabel,
      tag(this.owner, n, tab.kind, tab.taskId),
      {
        cwd: workingDirectory,
        command: ["pi", "--session", session, "--model", model, "--approve"],
        path_prepend: path,
        exit: { on_completion: false },
      },
      windowId,
    );
    return {
      ...worker({ ...tab, blockId }, "starting"),
      model,
      previousBlockId: tab.blockId,
      cwd: workingDirectory,
    };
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
    await this.rex.write(
      tab.blockId,
      lineWorker(tab.kind) ? `${JSON.stringify(msg)}\n` : `\x1b[200~${msg}\x1b[201~\r`,
    );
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

  async resolveReply(
    tab: Tab,
    status?: Status,
    chosen?: string,
    latest = true,
    since?: number,
    allowCompaction = false,
  ): Promise<Reply> {
    const journal = this.journal(tab);
    const name = chosen ?? (latest ? (await journalNames(journal)).at(-1) : undefined);
    const hook = name ? await fromJournal(journal, name) : undefined;
    if (hook) return hook;
    if (tab.kind === "pi") {
      const text = await piReply(await this.rex.resume(tab.blockId), status?.owner, {
        until: status ? Date.parse(status.updated_at) : undefined,
        since,
        currentTurn: status !== undefined,
        allowCompaction,
      });
      if (text) return { text, source: "pi-transcript" };
    }
    try {
      const text = await this.rex.format(tab.blockId);
      return {
        text: `[Rex terminal fallback — no matching worker reply]\n\n${text}`,
        source: "terminal",
      };
    } catch {
      return { text: "[Worker reply unavailable]", source: "unavailable" };
    }
  }

  async reply(n: number) {
    return this.resolveReply(await this.tab(n));
  }
}

function signature(status: Status) {
  return JSON.stringify([status.state, status.kind, status.msg, status.updated_at]);
}

function terminalAt(sig: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(sig);
    if (
      Array.isArray(parsed) &&
      (parsed[0] === "done" || parsed[0] === "error") &&
      typeof parsed[3] === "string"
    ) {
      const at = Date.parse(parsed[3]);
      return Number.isFinite(at) ? at : undefined;
    }
  } catch {
    return undefined;
  }
}

export class Watcher {
  private tabs = new Map<string, Tab>();
  private queue = Promise.resolve();
  private revision = -1;
  private statuses = new Map<string, Status>();
  private exited = new Set<string>();
  private saved = new Map<string, Checkpoint>();
  private cursors = new Map<string, string>();
  private turnSince = new Map<string, number>();
  private sawCompacting = new Set<string>();
  connectedAt?: string;

  constructor(
    private manager: Manager,
    private emit: (notice: Notice) => void,
    private warn: (msg: string) => void,
    checkpoints: Checkpoint[] = [],
    private saveBaseline: (checkpoint: Checkpoint) => void = () => {},
  ) {
    for (const entry of checkpoints) {
      const previous = this.saved.get(entry.blockId);
      if (!previous || previous.at <= entry.at) {
        this.saved.set(entry.blockId, entry);
        if (entry.cursor) this.cursors.set(entry.blockId, entry.cursor);
      }
      const at = terminalAt(entry.signature);
      if (at !== undefined) {
        const prev = this.turnSince.get(entry.blockId);
        if (prev === undefined || at + 1 > prev) this.turnSince.set(entry.blockId, at + 1);
      }
    }
  }

  rebind(
    emit: (notice: Notice) => void,
    warn: (msg: string) => void,
    saveBaseline: (checkpoint: Checkpoint) => void,
  ) {
    this.emit = emit;
    this.warn = warn;
    this.saveBaseline = saveBaseline;
  }

  private add(fn: () => Promise<void>) {
    const result = this.queue.then(fn);
    this.queue = result.catch((error: unknown) =>
      this.warn(error instanceof Error ? error.message : "Worker watcher failed"),
    );
    return this.queue;
  }

  replace<T extends { blockId: string; previousBlockId: string }>(
    fn: () => Promise<T | undefined>,
  ) {
    const next = this.queue.then(async () => {
      await this.refresh(true);
      const replacement = await fn();
      if (!replacement) return;
      const { blockId, previousBlockId } = replacement;
      const since = this.turnSince.get(previousBlockId) ?? Date.now();
      const checkpoint = {
        blockId,
        previousBlockId,
        at: Date.now(),
        signature: signature({ state: "done", updated_at: new Date(since - 1).toISOString() }),
      };
      this.saveBaseline(checkpoint);
      this.saved.set(blockId, checkpoint);
      this.turnSince.set(blockId, since);
      return replacement;
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async refresh(reconcile: boolean) {
    const view = await this.manager.view();
    if (!reconcile && view.revision <= this.revision) return;
    this.revision = view.revision;
    const previous = this.tabs;
    this.tabs = new Map(unique(tabs(view, this.manager.owner)).map((tab) => [tab.blockId, tab]));
    for (const block of previous.keys()) {
      if (this.tabs.has(block)) continue;
      this.statuses.delete(block);
      this.exited.delete(block);
      this.turnSince.delete(block);
      this.sawCompacting.delete(block);
    }
    if (!reconcile) return;
    this.connectedAt = new Date().toISOString();
    for (const [block, tab] of this.tabs) {
      const status = await this.manager.rex.status(block);
      const exit = status ? undefined : await this.manager.rex.exit(block);
      const previous = this.statuses.get(block);
      const saved = this.saved.get(block);
      const baseline =
        !previous && !saved && status && (status.state === "done" || status.state === "error")
          ? status
          : undefined;
      if (status && (previous || saved || status.state === "blocked"))
        await this.transition(block, status);
      else if (status && !baseline) this.statuses.set(block, status);
      if (exit !== undefined) {
        if (previous && !this.exited.has(block)) await this.exit(block, exit);
        else this.exited.add(block);
      }
      if (!status) this.statuses.delete(block);
      if (
        !this.cursors.has(block) &&
        !previous &&
        (status?.state === "done" || exit !== undefined)
      ) {
        const last = (await journalNames(this.manager.journal(tab))).at(-1);
        if (last) this.cursors.set(block, last);
      }
      if (baseline) {
        const checkpoint = {
          blockId: block,
          signature: signature(baseline),
          at: Date.now(),
          cursor: this.cursors.get(block),
        };
        this.saveBaseline(checkpoint);
        this.saved.set(block, checkpoint);
        this.statuses.set(block, baseline);
        const at = Date.parse(baseline.updated_at);
        if (Number.isFinite(at) && !this.turnSince.has(block)) this.turnSince.set(block, at + 1);
      }
    }
  }

  private async report(block: string, status: Status, consume = false, exited = false) {
    const tab = unique(await this.manager.tabs()).find((entry) => entry.blockId === block);
    if (!tab) return;
    let entry: string | undefined;
    if (consume) {
      const old = this.cursors.get(block) ?? "";
      entry = (await journalNames(this.manager.journal(tab))).find((name) => name > old);
      if (entry) this.cursors.set(block, entry);
    }
    const since = this.turnSince.get(block);
    const reply = await this.manager.resolveReply(
      tab,
      status,
      entry,
      !consume,
      since,
      this.sawCompacting.has(block),
    );
    const checkpoint = {
      blockId: block,
      signature: signature(status),
      at: Date.now(),
      cursor: this.cursors.get(block),
    };
    this.saved.set(block, checkpoint);
    let state = status.state;
    let reason = status.msg;
    let errors: PiError[] | undefined;
    if (tab.kind === "pi" && (state === "done" || state === "error")) {
      errors = await piErrors(await this.manager.rex.resume(block), status.owner, {
        until: Date.parse(status.updated_at),
        since,
      });
      if (errors?.length) {
        state = "error";
        reason = errors.map((item) => item.message).join(" → ");
      }
    }
    if (tab.kind === "pi" && exited && reply.source !== "pi-transcript" && !errors?.length) {
      state = "error";
      reason = `${status.msg ?? "exited"} without a reply`;
    }
    if (state === "done" || state === "error") {
      this.sawCompacting.delete(block);
      const at = Date.parse(status.updated_at);
      if (Number.isFinite(at)) this.turnSince.set(block, at + 1);
    }
    this.emit({
      worker: worker(tab, state),
      state,
      kind: status.kind,
      reason,
      ...(errors?.length ? { errors } : {}),
      reply,
      checkpoint,
    });
  }

  private async transition(block: string, status: Status) {
    const old = this.statuses.get(block);
    if (old && Date.parse(status.updated_at) < Date.parse(old.updated_at)) return;
    this.statuses.set(block, status);
    if (status.state === "idle") {
      this.sawCompacting.delete(block);
      if (old?.state === "working" || old?.state === "blocked" || this.turnSince.has(block)) {
        const at = Date.parse(status.updated_at);
        if (Number.isFinite(at)) {
          const prev = this.turnSince.get(block);
          if (prev === undefined || at + 1 > prev) this.turnSince.set(block, at + 1);
        }
      }
    } else if (status.state === "working" && old?.state !== "working") {
      this.sawCompacting.delete(block);
    }
    if (
      status.state === "working" &&
      old?.state === "working" &&
      status.msg === "Compacting context"
    )
      this.sawCompacting.add(block);
    const saved = this.saved.get(block);
    if (
      saved?.previousBlockId &&
      (status.state === "working" || status.state === "done" || status.state === "error")
    ) {
      const checkpoint = { blockId: block, at: Date.now(), signature: signature(status) };
      this.saveBaseline(checkpoint);
      this.saved.set(block, checkpoint);
      if (status.state !== "working") {
        const at = terminalAt(checkpoint.signature);
        if (at !== undefined)
          this.turnSince.set(block, Math.max(at + 1, this.turnSince.get(block) ?? 0));
      }
      return;
    }
    if (!reportable.has(status.state)) return;
    if (
      old?.state === status.state &&
      (status.state !== "blocked" || (old.kind === status.kind && old.msg === status.msg))
    )
      return;
    if (saved?.signature !== signature(status))
      await this.report(block, status, status.state === "done");
    else if (status.state === "done" || status.state === "error") {
      const at = Date.parse(status.updated_at);
      if (Number.isFinite(at)) this.turnSince.set(block, at + 1);
    }
  }

  private async exit(block: string, code: number) {
    if (this.exited.has(block)) return;
    this.exited.add(block);
    const state = finalState(code);
    if (this.statuses.get(block)?.state === state) return;
    await this.report(
      block,
      { state, msg: `child exited (${code})`, updated_at: new Date().toISOString() },
      false,
      true,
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
      if (event.reason !== "child_exited") this.statuses.delete(event.block);
    } else if (event.type === "exit") await this.exit(event.block, event.code);
  }

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const source = this.manager.rex.events(signal);
        const first = source.next();
        void first.catch(() => undefined);
        try {
          await this.add(() => this.refresh(true));
          let event = await first;
          while (!signal.aborted && !event.done) {
            const value = event.value;
            await this.add(() => this.event(value));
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
  }
}
