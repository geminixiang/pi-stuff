import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { Resume, Status } from "./rex.ts";

export type ReplySource = "pi-transcript" | "stop-hook" | "agy-stream" | "terminal" | "unavailable";
export type Outcome =
  | { kind: "transient"; attempt: number; retryAt: string; error: string }
  | { kind: "blocked"; attempts: number; error: string };
export interface Reply {
  text: string;
  source: ReplySource;
  outcome?: Outcome;
  incarnation?: string;
}
export interface Report extends Reply {
  path: string;
  at: string;
}
export type Journal =
  | { session: string; entry: string; outcome?: Outcome }
  | { text: string; source: "stop-hook" | "agy-stream" };

export const restartBackoff = { initialMs: 30_000, multiplier: 2, maximumMs: 600_000 };
export const restartLimit = 5;
export const restartDelay = (failures: number) =>
  Math.min(
    restartBackoff.initialMs * restartBackoff.multiplier ** (failures - 1),
    restartBackoff.maximumMs,
  );
export const incarnation = `${Date.now()}-${randomUUID()}`;
export const incarnationStart = (value: string) => Number(value.split("-", 1)[0]);

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function privateWrite(dir: string, name: string, text: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  await writeFile(tmp, text, { flag: "wx", mode: 0o600 });
  const path = join(dir, name);
  await rename(tmp, path);
  return path;
}

function stamp() {
  return `${Date.now()}-${process.hrtime.bigint().toString().padStart(24, "0")}-${randomUUID()}`;
}

export function recordReply(dir: string, entry: Journal, from = incarnation) {
  return privateWrite(dir, `${stamp()}.json`, JSON.stringify({ ...entry, incarnation: from }));
}

function outcomeOf(value: unknown): Outcome | undefined {
  if (!object(value) || typeof value.error !== "string") return;
  if (
    value.kind === "transient" &&
    typeof value.attempt === "number" &&
    typeof value.retryAt === "string"
  )
    return {
      kind: "transient",
      attempt: value.attempt,
      retryAt: value.retryAt,
      error: value.error,
    };
  if (value.kind === "blocked" && typeof value.attempts === "number")
    return { kind: "blocked", attempts: value.attempts, error: value.error };
}

function describe(outcome: Outcome) {
  return outcome.kind === "transient"
    ? `Run ended with a provider error (attempt ${outcome.attempt}/${restartLimit}); the worker resumes automatically at ${outcome.retryAt}. Error: ${outcome.error}`
    : `Run failed ${outcome.attempts} consecutive times; automatic resume stopped and the task is not finished. It needs a decision before it continues. Last error: ${outcome.error}`;
}

async function names(dir: string, extension: string) {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith(extension)).sort();
  } catch (error) {
    if (object(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

export const journalNames = (dir: string) => names(dir, ".json");

function textOf(entry: unknown, role: string) {
  if (
    !object(entry) ||
    !object(entry.message) ||
    entry.type !== "message" ||
    entry.message.role !== role
  )
    return;
  const content: unknown = entry.message.content;
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return;
  const text = content
    .flatMap((part: unknown) =>
      object(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("");
  return text.trim() ? text : undefined;
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

async function readPi(
  path: string,
  options: { entry?: string; session?: string; until?: number; since?: number; role?: string },
) {
  if (!isAbsolute(path)) return;
  const lines = (await readFile(path, "utf8")).split("\n");
  const header = parse(lines[0]);
  if (
    !object(header) ||
    header.type !== "session" ||
    (options.session && header.id !== options.session)
  )
    return;
  const role = options.role ?? "assistant";
  const entries = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for (const line of lines.slice(1)) {
    const entry = parse(line);
    if (!object(entry) || typeof entry.id !== "string") continue;
    if (options.entry) {
      if (entry.id === options.entry) return textOf(entry, role);
      continue;
    }
    if (
      options.until !== undefined &&
      typeof entry.timestamp === "string" &&
      Date.parse(entry.timestamp) > options.until
    )
      continue;
    entries.set(entry.id, entry);
    leaf = entry;
  }
  while (leaf) {
    const text = textOf(leaf, role);
    if (text !== undefined) {
      return options.since === undefined ||
        (typeof leaf.timestamp === "string" && Date.parse(leaf.timestamp) >= options.since)
        ? text
        : undefined;
    }
    const parent = leaf.parentId;
    if (typeof leaf.id === "string") entries.delete(leaf.id);
    leaf = typeof parent === "string" ? entries.get(parent) : undefined;
  }
}

async function optionalFile<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (error) {
    if (!object(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) throw error;
  }
}

export async function fromJournal(dir: string, name: string): Promise<Reply | undefined> {
  const data = parse(await readFile(join(dir, name), "utf8"));
  if (!object(data)) return;
  const stamped = typeof data.incarnation === "string" ? { incarnation: data.incarnation } : {};
  if (
    typeof data.text === "string" &&
    data.text.trim() &&
    (data.source === "agy-stream" || data.source === "stop-hook")
  ) {
    return { text: data.text, source: data.source, ...stamped };
  }
  if (typeof data.session !== "string" || typeof data.entry !== "string") return;
  const outcome = outcomeOf(data.outcome);
  if (outcome) return { text: describe(outcome), source: "pi-transcript", outcome, ...stamped };
  const session = data.session;
  const entry = data.entry;
  const text = await optionalFile(() => readPi(session, { entry }));
  if (text !== undefined) return { text, source: "pi-transcript", ...stamped };
}

export async function legacyPi(
  records: Resume[],
  owner?: Status["owner"],
  options: Parameters<typeof readPi>[1] = {},
) {
  const candidates = records.filter(
    (entry) =>
      entry.command[0] &&
      basename(entry.command[0]) === "pi" &&
      (!owner || (entry.owner.pid === owner.pid && entry.owner.name === owner.name)) &&
      (options.until === undefined || Date.parse(entry.reported_at) <= options.until),
  );
  if (candidates.length !== 1) return;
  const { command } = candidates[0];
  const flag = (name: string) =>
    command.includes(name) ? command[command.indexOf(name) + 1] : undefined;
  const id = flag("--session");
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
  const custom = flag("--session-dir");
  const dir =
    custom ??
    join(
      flag("--agent-dir") ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
      "sessions",
    );
  if (!isAbsolute(dir)) return;
  const dirs = custom
    ? [dir]
    : ((await optionalFile(() => readdir(dir, { withFileTypes: true }))) ?? [])
        .filter((item) => item.isDirectory())
        .map((item) => join(dir, item.name));
  const files = (
    await Promise.all(
      dirs.map(async (folder) =>
        (await names(folder, `_${id}.jsonl`)).map((name) => join(folder, name)),
      ),
    )
  ).flat();
  if (files.length !== 1) return;
  return optionalFile(() => readPi(files[0], { ...options, session: id }));
}

export async function saveReport(dir: string, reply: Reply, at: string): Promise<Report> {
  const path = await privateWrite(dir, `${stamp()}-${reply.source}.md`, reply.text);
  return { ...reply, path, at };
}

export async function lastReport(dir: string): Promise<Report | undefined> {
  const name = (await names(dir, ".md")).at(-1);
  if (!name) return;
  const path = join(dir, name);
  const at = new Date(Number(name.split("-")[0])).toISOString();
  const source = (
    ["pi-transcript", "stop-hook", "agy-stream", "terminal", "unavailable"] as const
  ).find((item) => name.endsWith(`-${item}.md`));
  if (!source) return;
  return { path, at, source, text: await readFile(path, "utf8") };
}
