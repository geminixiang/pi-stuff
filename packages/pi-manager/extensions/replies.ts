import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { Resume, Status } from "./rex.ts";

export type ReplySource = "pi-transcript" | "stop-hook" | "agy-stream" | "terminal" | "unavailable";
export interface Reply {
  text: string;
  source: ReplySource;
}
export interface PiError {
  at?: string;
  provider?: string;
  model?: string;
  message: string;
}
export type Journal = { text: string; source: "stop-hook" | "agy-stream" };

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

export function recordReply(dir: string, entry: Journal) {
  return privateWrite(dir, `${stamp()}.json`, JSON.stringify(entry));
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
  options: {
    session?: string;
    until?: number;
    since?: number;
    role?: string;
    currentTurn?: boolean;
    allowCompaction?: boolean;
  },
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
    if (
      options.currentTurn &&
      ((leaf.type === "compaction" && !options.allowCompaction) ||
        leaf.type === "custom_message" ||
        (leaf.type === "message" && object(leaf.message) && leaf.message.role === "user"))
    )
      return undefined;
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

async function readPiErrors(
  path: string,
  options: { session?: string; until?: number; since?: number },
): Promise<PiError[] | undefined> {
  if (!isAbsolute(path)) return;
  const lines = (await readFile(path, "utf8")).split("\n");
  const header = parse(lines[0]);
  if (
    !object(header) ||
    header.type !== "session" ||
    (options.session && header.id !== options.session)
  )
    return;
  const entries = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for (const line of lines.slice(1)) {
    const entry = parse(line);
    if (!object(entry) || typeof entry.id !== "string") continue;
    if (
      options.until !== undefined &&
      typeof entry.timestamp === "string" &&
      Date.parse(entry.timestamp) > options.until
    )
      continue;
    entries.set(entry.id, entry);
    leaf = entry;
  }
  const found: PiError[] = [];
  while (leaf) {
    if (leaf.type !== "message" && leaf.type !== "compaction" && leaf.type !== "custom_message") {
      const parent = leaf.parentId;
      if (typeof leaf.id === "string") entries.delete(leaf.id);
      leaf = typeof parent === "string" ? entries.get(parent) : undefined;
      continue;
    }
    if (
      leaf.type === "message" &&
      object(leaf.message) &&
      leaf.message.role === "assistant" &&
      leaf.message.stopReason === "error"
    ) {
      if (
        options.since !== undefined &&
        typeof leaf.timestamp === "string" &&
        Date.parse(leaf.timestamp) < options.since
      )
        break;
      const item: PiError = {
        message: String(leaf.message.errorMessage ?? "provider error"),
      };
      if (typeof leaf.timestamp === "string") item.at = leaf.timestamp;
      if (typeof leaf.message.provider === "string") item.provider = leaf.message.provider;
      if (typeof leaf.message.model === "string") item.model = leaf.message.model;
      found.push(item);
      const parent = leaf.parentId;
      if (typeof leaf.id === "string") entries.delete(leaf.id);
      leaf = typeof parent === "string" ? entries.get(parent) : undefined;
      continue;
    }
    break;
  }
  return found.length ? found.reverse() : undefined;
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
  if (
    typeof data.text === "string" &&
    data.text.trim() &&
    (data.source === "agy-stream" || data.source === "stop-hook")
  ) {
    return { text: data.text, source: data.source };
  }
}

async function piSessionFile(
  records: Resume[],
  owner?: Status["owner"],
  until?: number,
): Promise<{ file: string; id: string } | undefined> {
  const candidates = records.filter(
    (entry) =>
      entry.command[0] &&
      basename(entry.command[0]) === "pi" &&
      (!owner || (entry.owner.pid === owner.pid && entry.owner.name === owner.name)) &&
      (until === undefined || Date.parse(entry.reported_at) <= until),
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
  return { file: files[0], id };
}

export async function piReply(
  records: Resume[],
  owner?: Status["owner"],
  options: Parameters<typeof readPi>[1] = {},
) {
  const found = await piSessionFile(records, owner, options.until);
  if (!found) return;
  return optionalFile(() => readPi(found.file, { ...options, session: found.id }));
}

export async function piModel(records: Resume[], owner?: Status["owner"]) {
  const found = await piSessionFile(records, owner);
  if (!found) return;
  const contents = await optionalFile(() => readFile(found.file, "utf8"));
  if (!contents) return;
  const [first, ...lines] = contents.split("\n");
  const header = parse(first);
  if (!object(header) || header.type !== "session" || header.id !== found.id) return;
  let thinking: string | undefined;
  let model: string | undefined;
  for (const line of lines) {
    const entry = parse(line);
    if (!object(entry)) continue;
    if (
      entry.type === "model_change" &&
      typeof entry.provider === "string" &&
      typeof entry.modelId === "string"
    )
      model = `${entry.provider}/${entry.modelId}`;
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string")
      thinking = entry.thinkingLevel;
  }
  return model && (thinking ? `${model}:${thinking}` : model);
}

export async function piErrors(
  records: Resume[],
  owner?: Status["owner"],
  options: { until?: number; since?: number } = {},
) {
  const found = await piSessionFile(records, owner, options.until);
  if (!found) return;
  return optionalFile(() => readPiErrors(found.file, { ...options, session: found.id }));
}
