import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  BUILTIN_FAIL_PATTERNS,
  type ApprovalMode,
  buildEnv,
  cleanText,
  collapseMessage,
  contextSnippet,
  describeJob,
  formatDuration,
  isOk,
  type JobInfo,
  type JobState,
  jobWidgetLines,
  parseAt,
  readTail,
  riskyCommand,
  redact,
  sanitize,
  waitUntilScript,
} from "./lib.ts";
import { publish, retryMs, type Report } from "@geminixiang/pi-eventloop/mgrd";
import { createQueue, type Level, type Notice } from "./queue.ts";

const WIDGET_KEY = "bg-bash";
const MESSAGE_TYPE = "bg-bash";
const KILL_GRACE_MS = 5000;
const COLLAPSED_LINES = 3;
const NOTIFY_LINES = 30;
const NOTIFY_BYTES = 8 * 1024;
const OUTPUT_DEFAULT_LINES = 60;
const OUTPUT_MAX_BYTES = 40 * 1024;
const CHECKPOINT_BUSY_WARN_MS = 2_000;
const RECENT_MS = 60 * 60_000;
const RETAIN_MS = 24 * 60 * 60_000;
const READ_CHUNK = 1 << 20;
const CONTEXT_AFTER = 3;
const BATCH_MAX_LINES = 40;
const BATCH_BUFFER_LINES = 400;
const PREFLIGHT_TIMEOUT_MS = 120_000;
const PREFLIGHT_MAX_BYTES = 16 * 1024;
const IDLE_LINES = 10;
const YIELD_MAX_MS = 60_000;
const YIELD_LINES = 200;
const YIELD_PARTIAL_LINES = 10;
const YIELD_POLL_MS = 25;

export interface BgBashOptions {
  stateDir?: string;
  tickMs?: number;
  batchMs?: number;
  minGapMs?: number;
  maxNotifyPerHour?: number;
  /** off skips the gate, risky (default) asks for destructive commands, all asks for every command. */
  approval?: ApprovalMode;
  approvalTimeoutMs?: number;
}

interface Persisted extends JobInfo {
  owner: number;
  /** Session id of the owning pi session; several sessions (e.g. subagents) can share one pid. */
  session?: string;
  manager?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  timeoutAt?: number;
  purpose?: string;
  notifyLevel?: Level;
  awaited?: boolean;
  notifyOn?: string;
  urgentOn?: string;
  idleWarnSec?: number;
  failOn?: string;
  builtinFail: boolean;
  preflight?: string;
  approvalReason?: string;
  waitUntil?: { interval: number; maxWait: number };
  killRequested?: boolean;
  notified?: boolean;
  offset?: number;
  outbox?: Handoff[];
}

interface Handoff {
  report?: Report;
  notice: Notice;
}

interface Batch {
  lines: string[];
  matches: number[];
  firstAt: number;
  startOffset: number;
  extra: number;
}

interface Runtime {
  child?: ChildProcess;
  killTimer?: ReturnType<typeof setTimeout>;
  readOffset: number;
  doneOffset: number;
  partial: string;
  lastOutputAt: number;
  idleWarned: boolean;
  batch?: Batch;
  sentAt: number[];
  suppressed: number;
  preflighting?: boolean;
  yielding?: boolean;
  notifyRe?: RegExp;
  urgentRe?: RegExp;
  failRe?: RegExp;
}

interface Registry {
  seq: number;
  jobs: Persisted[];
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function compile(src: string | undefined): RegExp | undefined {
  if (!src) return undefined;
  return new RegExp(src);
}

function runCapture(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise((done) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      done({ code: null, output: String((e as Error).message) });
      return;
    }
    const add = (b: Buffer) => {
      if (out.length < PREFLIGHT_MAX_BYTES) out += b.toString("utf8");
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    const timer = setTimeout(() => child.kill("SIGKILL"), PREFLIGHT_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ code: null, output: out + String(e.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output: out });
    });
  });
}

export function createBgBash(options: BgBashOptions = {}) {
  return function (pi: ExtensionAPI) {
    const stateDir =
      options.stateDir ?? join(getAgentDir(), "bg-bash");
    const registryPath = join(stateDir, "jobs.json");
    const logDir = join(stateDir, "logs");
    const enqueue = createQueue(pi, 500);
    const awaitingAtTurnEnd = new Set<string>();
    let runningTurn = false;
    pi.on("agent_start", () => {
      runningTurn = true;
      awaitingAtTurnEnd.clear();
    });
    const tickMs = options.tickMs ?? 500;
    const batchMs = options.batchMs ?? 5000;
    const minGapMs = options.minGapMs ?? 30_000;
    const maxPerHour = options.maxNotifyPerHour ?? 20;
    const approvalTimeoutMs = () => options.approvalTimeoutMs ?? 60_000;
    const approvalMode = (): ApprovalMode => options.approval ?? "risky";
    const owner = process.pid;
    let session: string | undefined;
    let manager: string | null | undefined;
    let delivering = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    pi.events?.on("pi-stuff:role", (state) => {
      manager =
        state &&
        typeof state === "object" &&
        "role" in state &&
        state.role === "manager" &&
        "name" in state &&
        typeof state.name === "string" &&
        state.name
          ? state.name
          : null;
      void inBackground(refreshJobRoutes);
    });

    function sessionOf(ctx: ExtensionContext | undefined): string | undefined {
      try {
        return ctx?.sessionManager?.getSessionId?.() || undefined;
      } catch {
        return undefined;
      }
    }

    const jobs = new Map<string, Persisted>();
    const dirty = new Set<Persisted>();
    const checkpointFailures = new WeakMap<Persisted, {
      busySince?: number;
      warnedBusy?: boolean;
      warnedOther?: boolean;
    }>();
    const rt = new Map<string, Runtime>();
    let lastCtx: ExtensionContext | undefined;
    let closing = false;
    let disposed = false;
    let ticker: ReturnType<typeof setInterval> | undefined;

    const running = () => [...jobs.values()].filter((j) => j.state === "running");
    const scheduled = () => [...jobs.values()].filter((j) => j.state === "scheduled");
    const active = () =>
      [...jobs.values()].filter(
        (j) => j.state === "running" || j.state === "launch_unknown" || j.state === "scheduled" || j.state === "waiting_for_approval",
      );

    function readRegistry(): Registry {
      let reg: Registry;
      try {
        reg = JSON.parse(readFileSync(registryPath, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { seq: 0, jobs: [] };
      }
      if (!Number.isSafeInteger(reg.seq) || reg.seq < 0 || !Array.isArray(reg.jobs)) {
        throw new Error("Invalid background job registry");
      }
      return reg;
    }

    function busy(error: unknown) {
      return (error as { errcode?: number } | null)?.errcode === 5;
    }

    async function retryBusy<T>(action: () => T, budget: number): Promise<T> {
      const end = performance.now() + budget;
      for (;;) {
        try { return action(); } catch (error) {
          if (!busy(error) || performance.now() >= end) throw error;
          await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 20));
        }
      }
    }

    function withRegistry<T>(change: (reg: Registry) => T): T {
      mkdirSync(stateDir, { recursive: true });
      const lock = new DatabaseSync(join(stateDir, "registry-lock.sqlite"));
      try {
        lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
        return change(readRegistry());
      } finally {
        lock.close();
      }
    }

    function writeRegistry(reg: Registry) {
      const tmp = `${registryPath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(reg, null, 1), { flag: "wx", mode: 0o600, flush: true });
        renameSync(tmp, registryPath);
      } catch (error) {
        try { unlinkSync(tmp); } catch {}
        throw error;
      }
    }

    function snapshot(job: Persisted): Persisted {
      const r = rt.get(job.id);
      if (!r) return job;
      return { ...job, offset: r.batch ? r.batch.startOffset : r.doneOffset };
    }

    function save(changed: Persisted[]) {
      if (!changed.length) return;
      withRegistry((reg) => {
        const updates = new Map(changed.map(job => [job.id, snapshot(job)]));
        reg.jobs = reg.jobs.map(job => {
          const update = updates.get(job.id);
          updates.delete(job.id);
          return update ?? job;
        });
        if (updates.size) throw new Error("Cannot update an unregistered background job");
        writeRegistry(reg);
      });
    }

    function refreshWidget() {
      if (disposed) return;
      const lines = jobWidgetLines([...running(), ...scheduled()]);
      try {
        lastCtx?.ui.setWidget(
          WIDGET_KEY,
          lines.length
            ? () => ({
                render: (width) => lines.map((line) => truncateToWidth(line, width)),
                invalidate() {},
              })
            : undefined,
        );
      } catch {}
    }

    async function inBackground(action: () => void | Promise<unknown>) {
      try {
        await action();
      } catch (error) {
        const message = "Background job update failed: " + String(error);
        if (lastCtx?.ui?.notify) lastCtx.ui.notify(message, "error");
        else console.error(message);
      }
    }

    function checkpoint(job: Persisted) {
      try {
        if (disposed) return false;
        save([job]);
        dirty.delete(job);
        checkpointFailures.delete(job);
        return true;
      } catch (error) {
        const failure = checkpointFailures.get(job) ?? {};
        checkpointFailures.set(job, failure);
        const locked = busy(error);
        const now = performance.now();
        failure.busySince = locked ? failure.busySince ?? now : undefined;
        const warn = locked
          ? !failure.warnedBusy && now - (failure.busySince ?? now) >= CHECKPOINT_BUSY_WARN_MS
          : !failure.warnedOther;
        if (warn && lastCtx?.ui?.notify) {
          if (locked) failure.warnedBusy = true;
          else failure.warnedOther = true;
          lastCtx.ui.notify("Background job " + job.id + " checkpoint pending: " + String(error), "warning");
        }
        dirty.add(job);
        ensureTicker();
        return false;
      }
    }

    function refreshJobRoutes() {
      if (manager === undefined || disposed) return;
      const route = manager ?? undefined;
      const changed = active().filter(job => job.manager !== route);
      for (const job of changed) job.manager = route;
      for (const job of changed) checkpoint(job);
    }

    function ensureTicker() {
      if (ticker || disposed) return;
      ticker = setInterval(() => void inBackground(tick), tickMs);
      ticker.unref?.();
    }

    const isAwaited = (job: Persisted) => Boolean(job.waitUntil || job.awaited);

    function send(job: Persisted, content: string, details: { summary: string } & Record<string, unknown>) {
      if (disposed) return;
      const urgent = details.urgent === true ||
        (details.kind === "exit" && isAwaited(job)) ||
        (details.ok === false && (job.state !== "killed" || job.failReason));
      const level = urgent ? "urgent" : job.notifyLevel ?? "general";
      const purpose = job.purpose ?? (details.kind === "exit" ? undefined : job.command.slice(0, 80));
      const notice: Notice = {
        customType: MESSAGE_TYPE,
        level,
        summary: redact(`${details.summary}${purpose ? ` · ${purpose}` : ""}`),
        content: redact(`${content}${purpose ? `\nPurpose: ${purpose}` : ""}`),
        details: { ...details, summary: redact(details.summary) },
        reference: job.logPath,
      };
      const kind = details.kind === "exit" ? "finished" : details.kind === "match" ? "matched" : undefined;
      if (!kind) {
        enqueue(notice);
        return;
      }
      const owner = job.manager;
      const id = kind === "finished" ? `${job.logPath}:${job.endedAt}` : `${job.logPath}:match:${randomUUID()}`;
      (job.outbox ??= []).push({
        report: owner ? {
          id,
          source: "bg-bash",
          type: "bg-bash.job." + kind,
          subject: "job/" + owner + "/" + job.id,
          owner,
          time: new Date().toISOString(),
          data: { summary: notice.summary, content: notice.content },
        } : undefined,
        notice,
      });
      if (checkpoint(job)) void inBackground(deliver);
    }

    async function deliver() {
      if (delivering || closing || disposed || retry) return;
      delivering = true;
      try {
        for (;;) {
          const job = [...jobs.values()].find((each) => each.outbox?.length && !dirty.has(each));
          const next = job?.outbox?.[0];
          if (!job || !next || closing || disposed) return;
          let result: Awaited<ReturnType<typeof publish>> | undefined;
          try {
            if (next.report) result = await publish(next.report);
          } catch {
            if (!disposed && !retry) {
              retry = setTimeout(() => {
                retry = undefined;
                void inBackground(deliver);
              }, retryMs);
              retry.unref?.();
            }
            return;
          }
          if (disposed) return;
          if (result !== "stored" && !enqueue(next.notice)) return;
          const remaining = job.outbox!.slice(1);
          job.outbox = remaining.length ? remaining : undefined;
          checkpoint(job);
        }
      } finally {
        delivering = false;
      }
    }

    function signalGroup(job: Persisted, sig: NodeJS.Signals) {
      if (!job.pid) return;
      try {
        process.kill(-job.pid, sig);
      } catch {
        try {
          process.kill(job.pid, sig);
        } catch {}
      }
    }

    function kill(job: Persisted, reason?: string) {
      if (job.state === "scheduled" || job.state === "waiting_for_approval" || rt.get(job.id)?.preflighting) {
        if (job.state === "waiting_for_approval" && !job.failReason) job.failReason = reason ?? "approval cancelled";
        job.state = "killed";
        job.endedAt = Date.now();
        job.notified = true;
        return true;
      }
      if (job.state !== "running" && !(job.state === "launch_unknown" && job.pid)) return false;
      if (reason && !job.failReason) job.failReason = reason;
      job.killRequested = true;
      signalGroup(job, "SIGTERM");
      const r = runtimeFor(job);
      if (!r.killTimer) {
        r.killTimer = setTimeout(() => signalGroup(job, "SIGKILL"), KILL_GRACE_MS);
        r.killTimer.unref?.();
      }
      return true;
    }

    function runtimeFor(job: Persisted): Runtime {
      let r = rt.get(job.id);
      if (!r) {
        let mtime = Date.now();
        try {
          mtime = statSync(job.logPath).mtimeMs;
        } catch {}
        r = {
          readOffset: job.offset ?? 0,
          doneOffset: job.offset ?? 0,
          partial: "",
          lastOutputAt: Math.max(mtime, job.startedAt),
          idleWarned: false,
          sentAt: [],
          suppressed: 0,
        };
        try {
          r.notifyRe = compile(job.notifyOn);
          r.urgentRe = compile(job.urgentOn);
        } catch {}
        try {
          r.failRe = compile(job.failOn);
        } catch {}
        rt.set(job.id, r);
      }
      return r;
    }

    function handleLine(job: Persisted, r: Runtime, raw: string, endOffset: number) {
      const line = cleanText(raw);
      if (job.state === "running" && !job.killRequested) {
        const builtin = job.builtinFail
          ? BUILTIN_FAIL_PATTERNS.find((p) => p.re.test(line))
          : undefined;
        const custom = !builtin && r.failRe?.test(line);
        if (builtin || custom) {
          if (kill(
            job,
            `matched fail pattern${builtin ? ` (${builtin.name})` : ` /${job.failOn}/`}: ${line.trim().slice(0, 200)}`,
          )) checkpoint(job);
        }
      }
      const urgent = job.notify && r.urgentRe?.test(line);
      if (urgent) {
        const summary = `Background job ${job.id}${job.label ? ` (${job.label})` : ""}: ${line.trim().slice(0, 200)}`;
        send(job, `${summary}\nlog: ${job.logPath}`, { id: job.id, kind: "match", summary, urgent });
        return;
      }
      const matched = !!r.notifyRe && r.notifyRe.test(line);
      if (matched && !r.batch)
        r.batch = {
          lines: [],
          matches: [],
          firstAt: Date.now(),
          startOffset: endOffset - Buffer.byteLength(raw) - 1,
          extra: 0,
        };
      if (r.batch) {
        if (r.batch.lines.length < BATCH_BUFFER_LINES) {
          if (matched) r.batch.matches.push(r.batch.lines.length);
          r.batch.lines.push(line);
        } else if (matched) r.batch.extra++;
      }
    }

    function readNew(job: Persisted, r: Runtime) {
      let fd: number | undefined;
      try {
        fd = openSync(job.logPath, "r");
        const size = fstatSync(fd).size;
        if (size < r.readOffset) {
          r.readOffset = 0;
          r.doneOffset = 0;
        }
        while (r.readOffset < size) {
          const len = Math.min(READ_CHUNK, size - r.readOffset);
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, r.readOffset);
          r.readOffset += len;
          r.lastOutputAt = Date.now();
          r.idleWarned = false;
          const text = r.partial + buf.toString("utf8");
          const parts = text.split("\n");
          r.partial = parts.pop() ?? "";
          let pos = r.readOffset - Buffer.byteLength(text);
          for (const p of parts) {
            pos += Buffer.byteLength(p) + 1;
            r.doneOffset = pos;
            handleLine(job, r, p, pos);
          }
        }
      } catch {
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }

    function batchText(r: Runtime): string {
      const b = r.batch!;
      const more = b.extra ? `\n(+${b.extra} more matching lines)` : "";
      return contextSnippet(b.lines, b.matches, CONTEXT_AFTER, BATCH_MAX_LINES) + more;
    }

    function maybeFlush(job: Persisted, r: Runtime, now: number) {
      const b = r.batch;
      if (!b || now - b.firstAt < batchMs) return;
      r.sentAt = r.sentAt.filter((t) => now - t < 3_600_000);
      const last = r.sentAt[r.sentAt.length - 1] ?? 0;
      if (now - last < minGapMs) return;
      const count = b.matches.length + b.extra;
      if (r.sentAt.length >= maxPerHour) {
        r.suppressed += count;
        r.batch = undefined;
        return;
      }
      r.sentAt.push(now);
      const text = batchText(r);
      r.batch = undefined;
      if (!job.notify) return;
      const head = `Background job ${job.id}${job.label ? ` (${job.label})` : ""}: ${count} line${count === 1 ? "" : "s"} matched notify_on /${job.notifyOn}/ — still running`;
      send(job, `${head}\nlog: ${job.logPath}\n${text}`, {
        id: job.id,
        kind: "match",
        state: job.state,
        summary: `${head} · ${b.lines[b.matches[0]] ?? ""}`,
      });
    }

    /** number = exit code, string = signal name trapped by the wrapper, undefined = not finished/lost. */
    function exitCodeFile(job: Persisted): number | string | null | undefined {
      try {
        const t = readFileSync(`${job.logPath}.exit`, "utf8").trim();
        if (t === "") return undefined;
        if (/^SIG[A-Z0-9]+$/.test(t)) return t;
        const n = Number(t);
        return Number.isFinite(n) ? n : null;
      } catch {
        return undefined;
      }
    }

    function finish(job: Persisted) {
      const r = runtimeFor(job);
      readNew(job, r);
      if (r.partial) {
        handleLine(job, r, r.partial, r.readOffset);
        r.partial = "";
      }
      const result = exitCodeFile(job);
      const sig = typeof result === "string" ? result : undefined;
      const code = typeof result === "string" ? undefined : result;
      job.endedAt = job.endedAt ?? Date.now();
      job.exitCode = code ?? null;
      job.state = job.killRequested || code === undefined ? "killed" : "exited";
      if (!job.killRequested) {
        if (sig) job.signal = sig;
        else if (code === undefined) job.signal = job.signal ?? "lost (no exit code)";
      }
      if (r.killTimer) clearTimeout(r.killTimer);
      const pending = r.batch ? batchText(r) : "";
      r.batch = undefined;
      const suppressed = r.suppressed;
      const notify = (job.notify || isAwaited(job)) && !r.yielding && !job.notified;
      job.notified = true;
      if (notify) notifyDone(job, pending, suppressed);
      else checkpoint(job);
      rt.delete(job.id);
      refreshWidget();
    }

    function notifyDone(job: Persisted, pending = "", suppressed = 0) {
      const now = Date.now();
      const tail = readTail(job.logPath, NOTIFY_LINES, NOTIFY_BYTES);
      const ok = isOk(job);
      const body = [
        `Background job ${describeJob(job, now)}`,
        `log: ${job.logPath}`,
        ...(suppressed ? [`(notify_on: ${suppressed} matches suppressed by rate limit)`] : []),
        ...(pending ? [`\nUnreported notify_on matches:\n${pending}`] : []),
        tail.text
          ? `\n${tail.truncated ? `(last ${NOTIFY_LINES} lines)\n` : ""}${tail.text}`
          : "\n(no output)",
      ].join("\n");
      send(job, body, {
        id: job.id,
        kind: "exit",
        exitCode: job.exitCode,
        state: job.state,
        ok,
        summary: redact(describeJob(job, now)),
      });
    }

    function failJob(job: Persisted, reason: string, output: string, viaMessage: boolean) {
      job.state = "failed";
      job.failReason = reason;
      job.endedAt = Date.now();
      job.exitCode = null;
      const notify = viaMessage && (job.notify || isAwaited(job)) && !job.notified;
      job.notified = true;
      if (notify) {
        const head = `Background job ${describeJob(job, Date.now())}`;
        send(job, `${head}\n${sanitize(output).trim() || "(no output)"}`, {
          id: job.id,
          kind: "exit",
          state: job.state,
          ok: false,
          summary: redact(head),
        });
      } else checkpoint(job);
      refreshWidget();
    }

    async function spawnJob(job: Persisted, fd: number) {
      const env = buildEnv(process.env, job.env);
      const command = job.waitUntil
        ? waitUntilScript(job.waitUntil.interval, job.waitUntil.maxWait)
        : job.command;
      const wrapper = [
        'exit_file=$1; shift',
        'done_() { printf "%s" "$1" > "$exit_file.tmp" && mv "$exit_file.tmp" "$exit_file"; }',
        ...["INT", "TERM", "HUP", "QUIT", "PIPE", "USR1", "USR2"].map(
          (s) => `trap 'done_ SIG${s}; trap - ${s}; kill -${s} $$' ${s}`,
        ),
        'bash -c "$@"; rc=$?; done_ "$rc"; exit $rc',
      ].join("\n");
      job.startedAt = Date.now();
      if (job.timeoutSec && job.timeoutSec > 0)
        job.timeoutAt = job.startedAt + job.timeoutSec * 1000;
      const child = spawn("bash", ["-c", wrapper, "bash", `${job.logPath}.exit`, command, ...(job.waitUntil ? ["bash", job.command] : [])], {
        cwd: job.cwd,
        detached: true,
        stdio: ["ignore", fd, fd],
        env,
      });
      job.pid = child.pid;
      const r = runtimeFor(job);
      r.child = child;
      r.lastOutputAt = Date.now();
      child.unref();
      if (!child.pid) await once(child, "spawn");
      child.on("exit", () => void inBackground(() => {
        if (!disposed && (job.state === "running" || job.state === "launch_unknown")) finish(job);
      }));
      if (job.pid) {
        job.state = "running";
        if (!checkpoint(job)) job.state = "launch_unknown";
      }
      refreshWidget();
      ensureTicker();
    }

    function preserveCancellations(stopped: Persisted[]) {
      const errors: unknown[] = [];
      for (const job of stopped) {
        if (job.pid || job.state !== "killed") continue;
        try { writeFileSync(job.logPath + ".cancelled", "", { flag: "wx", mode: 0o600, flush: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Could not persist schedule cancellation: " + errors.join("; "));
    }

    async function launch(job: Persisted, viaMessage: boolean): Promise<string | undefined> {
      let fd: number | undefined;
      try {
        const cancelled = statSync(job.logPath + ".cancelled", { throwIfNoEntry: false }) ||
          (job.scheduledAt !== undefined && readRegistry().jobs.some(j => j.id === job.id && j.state === "killed"));
        if (cancelled) {
          job.state = "killed";
          job.endedAt = Date.now();
          job.notified = true;
          checkpoint(job);
          return undefined;
        }
        job.state = "launch_unknown";
        try { fd = openSync(job.logPath, "wx", 0o600); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !statSync(job.logPath).isFile()) throw error;
          checkpoint(job);
          ensureTicker();
          return undefined;
        }
        try { save([job]); } catch (error) {
          if (!busy(error)) throw error;
          dirty.add(job);
          ensureTicker();
        }
        if (job.preflight) {
          const tracking = runtimeFor(job);
          tracking.preflighting = true;
          const r = await runCapture(job.preflight, job.cwd, buildEnv(process.env, job.env)).finally(() => { tracking.preflighting = false; });
          if (disposed) return undefined;
          if (jobs.get(job.id)?.state !== "launch_unknown") return undefined;
          if (r.code !== 0) {
            const out = sanitize(r.output).trim();
            failJob(job, `preflight failed (exit ${r.code})`, out, viaMessage);
            return out;
          }
        }
        await spawnJob(job, fd);
      } catch (error) {
        if (job.pid) {
          job.state = "launch_unknown";
          dirty.add(job);
          ensureTicker();
        } else {
          failJob(job, String(error), "", viaMessage);
        }
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd); } catch (error) { lastCtx?.ui?.notify?.(String(error), "warning"); }
        }
      }
      return undefined;
    }

    function tick() {
      if (disposed) return;
      const now = Date.now();
      for (const job of jobs.values()) {
        if ((job.state === "running" || job.state === "launch_unknown") && job.pid &&
          job.timeoutAt && now >= job.timeoutAt && !job.killRequested && exitCodeFile(job) === undefined) {
          if (kill(job)) dirty.add(job);
        }
      }
      for (const job of dirty) {
        const confirmPid = job.state === "launch_unknown" && job.pid;
        if (confirmPid) job.state = "running";
        if (checkpoint(job)) void inBackground(deliver);
        else if (confirmPid) job.state = "launch_unknown";
      }
      for (const job of jobs.values()) {
        if (job.state === "launch_unknown") {
          if (exitCodeFile(job) !== undefined) finish(job);
          continue;
        }
        if (job.state === "scheduled") {
          if (now >= (job.scheduledAt ?? 0)) void inBackground(() => launch(job, true));
          continue;
        }
        if (job.state !== "running") continue;
        const r = runtimeFor(job);
        readNew(job, r);
        if (job.state !== "running") continue;
        maybeFlush(job, r, now);
        if (
          job.idleWarnSec &&
          job.idleWarnSec > 0 &&
          !r.idleWarned &&
          now - r.lastOutputAt >= job.idleWarnSec * 1000
        ) {
          r.idleWarned = true;
          if (job.notify) {
            const quiet = formatDuration(now - r.lastOutputAt);
            const tail = readTail(job.logPath, IDLE_LINES, NOTIFY_BYTES);
            const head = `Background job ${job.id}${job.label ? ` (${job.label})` : ""}: no output for ${quiet} — still running ${formatDuration(now - job.startedAt)}`;
            send(
              job,
              `${head}\nlog: ${job.logPath}\n${tail.text ? `last lines:\n${tail.text}` : "(no output yet)"}`,
              { id: job.id, kind: "idle", state: job.state, summary: head },
            );
          }
        }
        const exited = exitCodeFile(job) !== undefined || !alive(job.pid);
        if (exited) {
          const child = r.child;
          if (child && child.exitCode === null && child.signalCode === null && alive(job.pid))
            continue;
          finish(job);
        }
      }
      if (!dirty.size && !active().length && ticker) {
        clearInterval(ticker);
        ticker = undefined;
      }
    }

    function retentionHold(job: Persisted) {
      return job.state === "launch_unknown" || dirty.has(job) || Boolean(job.outbox?.length) ||
        (!job.notified && (job.notify || isAwaited(job)));
    }

    function prune() {
      const now = Date.now();
      for (const [id, j] of jobs) {
        if (
          !retentionHold(j) &&
          j.state !== "running" &&
          j.state !== "scheduled" &&
          j.state !== "waiting_for_approval" &&
          now - (j.endedAt ?? j.startedAt) > RETAIN_MS
        ) {
          jobs.delete(id);
          rt.delete(id);
        }
      }
    }

    function recoverable(job: Persisted) {
      return Boolean(session && job.session === session && job.owner !== owner && !alive(job.owner) &&
        ((job.state === "running" && job.pid && !alive(job.pid)) ||
          ((job.state === "exited" || job.state === "killed" || job.state === "failed") && job.outbox?.length)));
    }

    async function adopt() {
      let recover = false;
      const collect = (reg: Registry, locked: boolean) => {
        const now = Date.now();
        const keep: Persisted[] = [];
        const expiredLogs: string[] = [];
        for (const j of reg.jobs) {
          const reconcile = recoverable(j);
          if (reconcile) recover = true;
          const ended =
            j.state !== "running" && j.state !== "scheduled" && j.state !== "waiting_for_approval";
          if (!retentionHold(j) && ended && now - (j.endedAt ?? j.startedAt) > RETAIN_MS) {
            expiredLogs.push(j.logPath, `${j.logPath}.exit`, `${j.logPath}.cancelled`);
            continue;
          }
          if (
            !ended && !reconcile && !retentionHold(j) &&
            j.owner !== owner &&
            !alive(j.owner) &&
            !alive(j.pid) &&
            now - j.startedAt > RETAIN_MS
          ) continue;
          keep.push(j);
          if (j.owner !== owner || jobs.has(j.id)) continue;
          // Same pid is not enough: in-process subagent sessions share it. Only adopt
          // our own session's jobs.
          if (j.session === session) jobs.set(j.id, j);
        }
        if (!locked) return;
        if (keep.length !== reg.jobs.length) writeRegistry({ seq: reg.seq, jobs: keep });
        for (const path of expiredLogs) {
          try { unlinkSync(path); } catch {}
        }
      };
      try { withRegistry(reg => collect(reg, true)); } catch (error) {
        if (!busy(error)) throw error;
        collect(readRegistry(), false);
      }
      void inBackground(refreshJobRoutes);
      for (const j of jobs.values())
        if (j.state === "running" || j.state === "scheduled") runtimeFor(j);
      if (active().length) ensureTicker();
      tick();
      if (recover) {
        const settled = await retryBusy(() => withRegistry(reg => {
          if (closing || disposed) return [];
          const claimed = reg.jobs.filter(recoverable);
          for (const job of claimed) job.owner = owner;
          if (claimed.length) writeRegistry(reg);
          return claimed;
        }), 60_000);
        for (const job of settled) {
          jobs.set(job.id, job);
          if (job.state === "running") finish(job);
        }
      }
    }

    function visible(all: boolean): Persisted[] {
      prune();
      const now = Date.now();
      return [...jobs.values()].filter(
        (j) =>
          all ||
          j.state === "running" ||
          j.state === "scheduled" ||
          j.state === "waiting_for_approval" ||
          now - (j.endedAt ?? j.startedAt) <= RECENT_MS,
      );
    }

    function output(id: string | undefined, lines: number, all = false): string {
      if (!id) {
        const list = visible(all);
        const hidden = jobs.size - list.length;
        const more =
          hidden > 0
            ? `\n(${hidden} older finished job${hidden === 1 ? "" : "s"} hidden; pass all: true)`
            : "";
        return redact(
          list.length
            ? list.map((j) => describeJob(j, Date.now())).join("\n") + more
            : `No background jobs.${more}`,
        );
      }
      const job = jobs.get(id);
      if (!job) throw new Error(`No background job ${id}`);
      const tail = readTail(job.logPath, Math.max(1, lines), OUTPUT_MAX_BYTES);
      return redact(
        [
          describeJob(job, Date.now()),
          `log: ${job.logPath} (${tail.size} bytes)`,
          tail.text
            ? `${tail.truncated ? `(showing last ${lines} lines)\n` : ""}${tail.text}`
            : job.state === "scheduled"
              ? "(not started yet)"
              : "(no output yet)",
        ].join("\n"),
      );
    }

    pi.registerMessageRenderer<{
      state?: string;
      exitCode?: number | null;
      summary?: string;
      ok?: boolean;
      kind?: string;
    }>(MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
      const content = typeof message.content === "string" ? message.content : "";
      const d = message.details;
      const color =
        d?.kind === "match"
          ? "accent"
          : d?.kind === "idle"
            ? "warning"
            : (d?.ok ?? (d?.state === "exited" && d?.exitCode === 0))
              ? "success"
              : "warning";
      const label = theme.fg(color, "[bg-bash]");
      const body = expanded ? content : collapseMessage(content, COLLAPSED_LINES);
      const hint = expanded || body === content ? "" : `\n${theme.fg("dim", "(ctrl+o to expand)")}`;
      const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
      box.addChild(new Text(`${label} ${body}${hint}`, 0, 0));
      return box;
    });

    pi.on("session_start", async (_e, ctx) => {
      closing = false;
      disposed = false;
      lastCtx = ctx;
      session = sessionOf(ctx);
      await adopt();
      refreshWidget();
      void inBackground(deliver);
      await promptPending(ctx);
    });

    pi.on("agent_end", (_event, ctx) => {
      runningTurn = false;
      lastCtx = ctx;
      const changed: Persisted[] = [];
      for (const id of awaitingAtTurnEnd) {
        const job = jobs.get(id);
        if (job?.state === "running" && job.awaited === undefined && exitCodeFile(job) === undefined) {
          job.awaited = true;
          changed.push(job);
        }
      }
      awaitingAtTurnEnd.clear();
      for (const job of changed) checkpoint(job);
    });

    pi.on("session_shutdown", async (e) => {
      const reason = (e as { reason?: string } | undefined)?.reason;
      if (closing || disposed) return;
      closing = true;
      const changed = active();
      if (reason !== "reload") {
        for (const job of changed) {
          if (job.state === "running" && exitCodeFile(job) !== undefined && !alive(job.pid)) {
            finish(job);
            continue;
          }
          const wasRunning = Boolean(job.pid);
          if (!kill(job)) continue;
          if (wasRunning) {
            job.state = "killed";
            job.endedAt = Date.now();
          }
          job.notified = true;
        }
      }
      try {
        await retryBusy(() => save([...new Set([...changed, ...dirty])]), 60_000);
      } catch (error) {
        preserveCancellations([...new Set([...changed, ...dirty])]);
        throw error;
      } finally {
        disposed = true;
        clearTimeout(retry);
        retry = undefined;
        if (ticker) clearInterval(ticker);
        ticker = undefined;
        for (const r of rt.values()) r.child?.removeAllListeners("exit");
      }
      try {
        lastCtx?.ui.setWidget(WIDGET_KEY, undefined);
      } catch {}
    });

    function denyApproval(job: Persisted, why = "approval denied") {
      job.state = "killed";
      job.endedAt = Date.now();
      job.notified = true;
      job.failReason = why;
      checkpoint(job);
      refreshWidget();
    }

    const approvalFailures = {
      deny: "approval denied",
      timeout: "approval timed out",
      aborted: "approval aborted",
    } as const;

    async function decideApproval(
      job: Persisted,
      ctx: ExtensionContext,
      signal: AbortSignal | undefined,
    ): Promise<"approve" | "pending" | keyof typeof approvalFailures> {
      if (signal?.aborted) return "aborted";
      const ui = ctx.ui as { confirm?: ExtensionContext["ui"]["confirm"] } | undefined;
      if (!ui || typeof ui.confirm !== "function") return "pending";
      const timeoutMs = approvalTimeoutMs();
      const deadline = performance.now() + timeoutMs;
      const abort = new AbortController();
      let settle!: (reason: "timeout" | "aborted") => void;
      const stop = new Promise<"timeout" | "aborted">((resolve) => {
        settle = resolve;
      });
      const finish = (reason: "timeout" | "aborted") => {
        settle(reason);
        abort.abort();
      };
      const onAbort = () => finish("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      try {
        return await Promise.race([
          stop,
          ui
            .confirm(
              `Approve background command? ${job.id} (${job.approvalReason})`,
              `${job.cwd}\n${job.command}\n\nDenying or timing out runs nothing.`,
              { timeout: timeoutMs, signal: abort.signal },
            )
            .then((value) => {
              if (signal?.aborted) return "aborted" as const;
              if (performance.now() >= deadline) return "timeout" as const;
              return value === true ? "approve" as const : "deny" as const;
            }),
        ]);
      } catch {
        return "aborted";
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }

    async function launchApproved(job: Persisted): Promise<JobState> {
      if (job.scheduledAt !== undefined && job.scheduledAt > Date.now()) {
        job.state = "scheduled";
        checkpoint(job);
        ensureTicker();
        refreshWidget();
        return job.state;
      }
      await launch(job, false);
      return job.state;
    }

    /** Ask before a risky command. Returns a tool result when the command must not start yet. */
    async function gateApproval(
      job: Persisted,
      ctx: ExtensionContext,
      signal: AbortSignal | undefined,
    ) {
      const reason = job.approvalReason;
      if (!reason) return null;
      const decision = await decideApproval(job, ctx, signal);
      if (decision === "pending") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Waiting for approval of ${job.id} (${reason}): ${job.command}\nNothing has been run. Approve or deny with bash_bg_approve.`,
            },
          ],
          details: { id: job.id, state: job.state, approval: "pending" as const },
        };
      }
      if (decision !== "approve") {
        const failure = approvalFailures[decision];
        denyApproval(job, failure);
        return {
          content: [
            {
              type: "text" as const,
              text: `${failure}: ${job.id}: ${job.command}\nNothing was run.`,
            },
          ],
          details: { id: job.id, state: job.state, approval: decision },
        };
      }
      await launchApproved(job);
      return null;
    }

    async function promptPending(ctx: ExtensionContext) {
      for (const job of jobs.values()) {
        if (job.state !== "waiting_for_approval") continue;
        if (job.session && session && job.session !== session) continue;
        const decision = await decideApproval(job, ctx, undefined);
        if (decision === "pending") continue;
        if (decision !== "approve") {
          denyApproval(job, approvalFailures[decision]);
          continue;
        }
        await launchApproved(job);
      }
    }

    pi.registerTool({
      name: "bash_bg",
      label: "Background bash",
      description:
        "Start a shell command in the background and return immediately with a job id. Use for anything that may take longer than about 30 seconds (builds, deploys, waiting/polling, large queries, sleeps). Output goes to a log file; general notifications wait for the next user prompt; urgent notifications steer the active turn or start one when idle. Jobs survive /reload. Options: notify_on (regex) reports matching lines while it keeps running — use for long-lived watchers instead of restarting a script per event; idle_warn warns when output stalls; wait_until re-runs command every interval seconds until it exits 0 (use instead of hand-written polling loops); at delays the start; ok_codes marks expected non-zero exits as success; preflight checks (e.g. auth) before starting; fail_on adds kill patterns (gcloud/gh auth errors are built in). Colors and pagers are disabled by default; use env to override. yield_ms waits up to that many ms: if the command exits by then you get its exit code and output directly (no later message); otherwise it keeps running in the background as usual. Risky commands (rm -rf outside the system temp dir, git push --force, git reset --hard, dd, mkfs, chmod -R) wait for approval before anything runs; denying or timing out runs nothing.",
      promptSnippet:
        "bash_bg: run a long shell command in the background; set awaited: true to resume on completion",
      promptGuidelines: [
        "For shell work likely to take more than ~30 seconds (deploys, builds, waiting on CI/Cloud Build, sleeps, long queries), use bash_bg instead of bash, tell the user what is running, and end your turn. Set awaited: true to explicitly resume on completion.",
        "Never sleep or poll in a loop waiting for a bash_bg job; use bash_bg_output only when the user asks for progress or you need intermediate output.",
        "For commands that usually finish in seconds but might hang or run long, use bash_bg with yield_ms (e.g. 10000) instead of bash; plain bash is still fine for trivially short commands.",
        "To wait for a condition, use bash_bg with wait_until: true and a check command instead of a sleep loop; to watch a stream of events, use one long-running job with notify_on instead of a script that exits per event.",
        "Destructive commands are not started until the user approves them. If approval is pending, do not run the command another way; wait for bash_bg_approve or the confirmation dialog.",
      ],
      parameters: Type.Object({
        command: Type.String({
          description: "Shell command, run with bash -c (with wait_until: the check to repeat)",
        }),
        label: Type.Optional(Type.String({ description: "Short name shown in job lists" })),
        purpose: Type.Optional(Type.String({ description: "Task ID or one-line reason for this job" })),
        notify_level: Type.Optional(Type.Union([Type.Literal("urgent"), Type.Literal("general")], {
          description: "General (default) waits for the next user prompt; urgent is delivered immediately. Awaited completions and reported unexpected failures are urgent.",
        })),
        cwd: Type.Optional(
          Type.String({ description: "Working directory (defaults to the session cwd)" }),
        ),
        timeout: Type.Optional(
          Type.Number({ description: "Kill the job after this many seconds" }),
        ),
        notify: Type.Optional(
          Type.Boolean({
            description: "Enable job notifications (default true); awaited completions still notify",
          }),
        ),
        notify_on: Type.Optional(
          Type.String({
            description:
              "Regex; report matching output while the job runs. Set notify_level to urgent for explicit alerts.",
          }),
        ),
        urgent_on: Type.Optional(Type.String({ description: "Regex for explicit alerts that wake Pi, separate from routine notify_on lines" })),
        idle_warn: Type.Optional(
          Type.Number({
            description:
              "Seconds without new output before one 'no output' warning (re-arms on output)",
          }),
        ),
        awaited: Type.Optional(Type.Boolean({
          description: "Resume this session when the job ends, including on failure. Defaults to true when a routine job is still running at the end of the agent's turn; scheduled jobs and jobs with custom notification settings are excluded. wait_until always resumes the session.",
        })),
        wait_until: Type.Optional(
          Type.Boolean({
            description:
              "Treat command as a check; re-run it every interval s until it exits 0 or max_wait s pass",
          }),
        ),
        interval: Type.Optional(
          Type.Number({ description: "wait_until: seconds between checks (default 30)" }),
        ),
        max_wait: Type.Optional(
          Type.Number({
            description: "wait_until: give up after this many seconds (default 3600)",
          }),
        ),
        at: Type.Optional(
          Type.String({ description: "Start later: ISO-8601 time or relative +90s/+10m/+2h" }),
        ),
        env: Type.Optional(
          Type.Record(Type.String(), Type.String(), {
            description:
              "Extra/override environment variables (defaults: NO_COLOR=1, TERM=dumb, pagers=cat, gcloud no prompts/color)",
          }),
        ),
        fail_on: Type.Optional(
          Type.String({
            description:
              'Regex; a matching output line kills the job. Adds to built-in gcloud/gh auth-failure patterns; "" disables the built-ins',
          }),
        ),
        builtin_fail: Type.Optional(
          Type.Boolean({
            description:
              "Use built-in auth-failure kill patterns (default true). Set false for watchers that relay other programs' output, or a relayed auth error will kill them",
          }),
        ),
        preflight: Type.Optional(
          Type.String({
            description:
              "Command run first (e.g. gcloud auth print-access-token >/dev/null); job does not start if it fails",
          }),
        ),
        yield_ms: Type.Optional(
          Type.Number({
            description: `Wait up to this many ms (max ${YIELD_MAX_MS}) for the job to exit and return its output directly; if still running it continues in the background. Not with wait_until or at`,
          }),
        ),
        ok_codes: Type.Optional(
          Type.Array(Type.Number(), {
            description: "Exit codes that count as success (default [0])",
          }),
        ),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        lastCtx = ctx;
        const yieldMs = params.yield_ms;
        if (yieldMs !== undefined) {
          if (!Number.isFinite(yieldMs) || yieldMs <= 0 || yieldMs > YIELD_MAX_MS)
            throw new Error(`Invalid yield_ms ${yieldMs}: must be > 0 and <= ${YIELD_MAX_MS}`);
          if (params.wait_until) throw new Error("yield_ms cannot be combined with wait_until");
          if (params.at) throw new Error("yield_ms cannot be combined with at");
        }
        const cwd = params.cwd
          ? isAbsolute(params.cwd)
            ? params.cwd
            : resolve(ctx.cwd, params.cwd)
          : ctx.cwd;
        const now = Date.now();
        const scheduledAt = params.at ? parseAt(params.at, now) : undefined;
        for (const [name, src] of [
          ["notify_on", params.notify_on],
          ["urgent_on", params.urgent_on],
          ["fail_on", params.fail_on],
        ] as const) {
          try {
            compile(src);
          } catch (e) {
            throw new Error(`Invalid ${name} regex: ${(e as Error).message}`);
          }
        }
        mkdirSync(logDir, { recursive: true });
        session ??= sessionOf(ctx);
        const mode = approvalMode();
        const reason = mode === "all" ? "all commands" : mode === "risky" ? riskyCommand(params.command, cwd) : undefined;
        const job = await retryBusy(() => withRegistry((reg) => {
          if (closing || disposed || signal?.aborted) throw new Error("Background job submission cancelled");
          const seq = reg.jobs.reduce((max, job) => Math.max(max, Number(/^bg(\d+)$/.exec(job.id)?.[1]) || 0), reg.seq) + 1;
          if (!Number.isSafeInteger(seq)) throw new Error("Background job ID space exhausted");
          const id = "bg" + seq;
          const job: Persisted = {
            id,
            owner,
            session,
            manager: manager ?? undefined,
            command: params.command,
            label: params.label,
            purpose: params.purpose,
            notifyLevel: params.notify_level,
            awaited: params.awaited,
            cwd,
            logPath: join(logDir, `${id}.log`),
            startedAt: scheduledAt ?? now,
            state: reason ? "waiting_for_approval" : "scheduled",
            approvalReason: reason ?? undefined,
            notify: params.notify !== false,
            scheduledAt,
            okCodes: params.ok_codes?.length ? params.ok_codes : undefined,
            env: params.env,
            timeoutSec: params.timeout,
            notifyOn: params.notify_on || undefined,
            urgentOn: params.urgent_on || undefined,
            idleWarnSec: params.idle_warn,
            failOn: params.fail_on || undefined,
            builtinFail: params.builtin_fail !== false && params.fail_on !== "",
            preflight: params.preflight || undefined,
            waitUntil: params.wait_until
              ? {
                  interval: Math.max(1, Math.round(params.interval ?? 30)),
                  maxWait: Math.max(1, Math.round(params.max_wait ?? 3600)),
                }
              : undefined,
          };
          reg.jobs.push(job);
          reg.seq = seq;
          writeRegistry(reg);
          return job;
        }), 5000);
        const { id } = job;
        jobs.set(id, job);
        if (runningTurn && !ctx.isIdle() && job.awaited === undefined && job.notify &&
          !job.waitUntil && !job.scheduledAt && !job.notifyOn && !job.urgentOn &&
          !job.idleWarnSec && !job.notifyLevel) awaitingAtTurnEnd.add(id);
        const gated = await gateApproval(job, ctx, signal);
        if (gated) return gated;
        let text: string;
        if (job.state === "scheduled" && scheduledAt !== undefined && scheduledAt > now) {
          ensureTicker();
          refreshWidget();
          text = `Scheduled ${id} to start at ${new Date(scheduledAt).toISOString()} (in ${formatDuration(scheduledAt - now)}). Log: ${job.logPath}\nYou will get a message when it exits. Cancel with bash_bg_kill.`;
        } else {
          const pre = job.state === "scheduled" ? await launch(job, false) : undefined;
          if (yieldMs !== undefined && job.state === "running") {
            const tracking = runtimeFor(job);
            tracking.yielding = true;
            const end = Date.now() + yieldMs;
            while (job.state === "running" && Date.now() < end && !signal?.aborted && !disposed) {
              await new Promise((r) => setTimeout(r, Math.min(YIELD_POLL_MS, end - Date.now())));
            }
            tracking.yielding = false;
          }
          if (yieldMs !== undefined && (job.state === "exited" || job.state === "killed")) {
            checkpoint(job);
            const tail = readTail(job.logPath, YIELD_LINES, OUTPUT_MAX_BYTES);
            text = redact(
              [
                describeJob(job, Date.now()),
                `log: ${job.logPath}`,
                tail.text
                  ? `${tail.truncated ? `(last ${YIELD_LINES} lines)\n` : ""}${tail.text}`
                  : "(no output)",
              ].join("\n"),
            );
          } else if (yieldMs !== undefined && job.state === "running") {
            const tail = readTail(job.logPath, YIELD_PARTIAL_LINES, NOTIFY_BYTES);
            text = redact(
              [
                `Started ${id} (pid ${job.pid}). Log: ${job.logPath}`,
                `Still running after ${formatDuration(Date.now() - job.startedAt)}; it continues in the background and you will get a message when it exits${job.notifyOn ? " and when output matches notify_on" : ""}.`,
                tail.text
                  ? `${tail.truncated ? `(last ${YIELD_PARTIAL_LINES} lines)\n` : ""}${tail.text}`
                  : "(no output yet)",
              ].join("\n"),
            );
          } else if (job.state === "running")
            text = `Started ${id} (pid ${job.pid}). Log: ${job.logPath}\nYou will get a message when it exits${job.notifyOn ? " and when output matches notify_on" : ""}. End your turn unless there is other work to do.`;
          else if (job.state === "launch_unknown") text = describeJob(job, Date.now());
          else if (pre !== undefined)
            text = redact(`Did not start ${id}: ${job.failReason}\n${pre || "(no output)"}`);
          else text = `Failed to start ${id}: ${job.failReason ?? job.signal ?? "unknown error"}`;
        }
        return {
          content: [{ type: "text", text }],
          details: {
            id,
            pid: job.pid,
            logPath: job.logPath,
            state: job.state,
            ...(job.approvalReason ? { approval: "approve" as const } : {}),
            ...(job.state === "exited" || job.state === "killed"
              ? { exitCode: job.exitCode, ok: isOk(job) }
              : {}),
          },
        };
      },
    });

    pi.registerTool({
      name: "bash_bg_output",
      label: "Background bash output",
      description:
        "List background jobs (omit id: running, scheduled and finished in the last hour; all: true for everything), or show one job's status and the last lines of its output.",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Job id such as bg1" })),
        lines: Type.Optional(
          Type.Number({
            description: `Number of trailing lines (default ${OUTPUT_DEFAULT_LINES})`,
          }),
        ),
        all: Type.Optional(Type.Boolean({ description: "List all remembered jobs (last 24 h)" })),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        lastCtx = ctx;
        return {
          content: [
            {
              type: "text",
              text: output(params.id, params.lines ?? OUTPUT_DEFAULT_LINES, params.all === true),
            },
          ],
          details: {},
        };
      },
    });

    function killTargets(arg: string): Persisted[] {
      return arg === "all" ? active() : [jobs.get(arg)].filter((j): j is Persisted => !!j);
    }

    pi.registerTool({
      name: "bash_bg_kill",
      label: "Background bash kill",
      description:
        'Stop a background job by id, or "all" (also cancels scheduled jobs). Sends SIGTERM to its process group, then SIGKILL after 5 seconds.',
      parameters: Type.Object({ id: Type.String({ description: 'Job id, or "all"' }) }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        lastCtx = ctx;
        const targets = killTargets(params.id);
        if (!targets.length)
          return {
            content: [
              {
                type: "text",
                text: params.id === "all" ? "No running jobs." : `No background job ${params.id}`,
              },
            ],
            details: {},
          };
        const stopped = targets.filter((j) => kill(j));
        preserveCancellations(stopped.filter(job => !checkpoint(job)));
        refreshWidget();
        const killed = stopped.map(job => job.id);
        return {
          content: [
            {
              type: "text",
              text: killed.length ? `Stopping ${killed.join(", ")}` : "Nothing was running.",
            },
          ],
          details: { killed },
        };
      },
    });

    pi.registerTool({
      name: "bash_bg_approve",
      label: "Approve background command",
      description:
        "Approve or deny a background command that is waiting for approval. Approving runs exactly the command that was requested. Denying runs nothing. Use this when there is no confirmation dialog, including RPC and other headless sessions.",
      parameters: Type.Object({
        id: Type.String({ description: "Job id such as bg1" }),
        approve: Type.Boolean({ description: "True to run the command, false to deny it" }),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        lastCtx = ctx;
        const job = jobs.get(params.id);
        if (!job || job.state !== "waiting_for_approval") {
          return {
            content: [
              {
                type: "text",
                text:
                  job ? `Job ${params.id} is ${job.state}, not waiting for approval.` : `No background job ${params.id}`,
              },
            ],
            details: { id: params.id, approval: params.approve ? "approve" : "deny" },
          };
        }
        if (!params.approve) {
          denyApproval(job);
          return {
            content: [{ type: "text", text: `Denied ${job.id}: ${job.command}\nNothing was run.` }],
            details: { id: job.id, state: job.state, approval: "deny" },
          };
        }
        const state = await launchApproved(job);
        const started = state === "running";
        const waiting = state === "scheduled";
        return {
          content: [
            {
              type: "text",
              text: started
                ? `Approved and started ${job.id} (pid ${job.pid}). Log: ${job.logPath}`
                : state === "launch_unknown" ? describeJob(job, Date.now()) : waiting
                  ? `Approved ${job.id}. It stays scheduled and has not run yet.`
                  : `Approved ${job.id}, but it did not start: ${job.failReason ?? "unknown error"}`,
            },
          ],
          details: { id: job.id, pid: job.pid, state, approval: "approve" },
        };
      },
    });
  };
}

export default createBgBash();
