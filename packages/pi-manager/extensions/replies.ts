import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { Resume, Status } from "./rex.ts";

export const replySources = [
  "pi-transcript",
  "claude-transcript",
  "codex-rollout",
  "terminal",
  "unavailable",
] as const;
export type ReplySource = (typeof replySources)[number];
export interface Reply {
  text: string;
  source: ReplySource;
}
export interface Report extends Reply {
  path: string;
  at: string;
}

export const restartBackoff = { initialMs: 30_000, multiplier: 2, maximumMs: 600_000 };
export const restartLimit = 5;
export const restartDelay = (failures: number) =>
  Math.min(
    restartBackoff.initialMs * restartBackoff.multiplier ** (failures - 1),
    restartBackoff.maximumMs,
  );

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

async function names(dir: string, extension: string) {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith(extension)).sort();
  } catch (error) {
    if (object(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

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

export async function piReply(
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
  const source = replySources.find((item) => name.endsWith(`-${item}.md`));
  if (!source) return;
  return { path, at, source, text: await readFile(path, "utf8") };
}

async function lines(path: string) {
  const text = await optionalFile(() => readFile(path, "utf8"));
  return (text ?? "").split("\n").flatMap((line) => {
    const value = parse(line);
    return object(value) ? [value] : [];
  });
}

export async function claudeReply(records: Resume[], owner?: Status["owner"]) {
  const record = records.find(
    (entry) =>
      entry.program === "claude" &&
      (!owner || entry.owner.pid === owner.pid) &&
      entry.command.includes("--resume"),
  );
  const id = record?.command[record.command.indexOf("--resume") + 1];
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const folders = (await optionalFile(() => readdir(root, { withFileTypes: true }))) ?? [];
  for (const folder of folders.filter((item) => item.isDirectory())) {
    const entries = await lines(join(root, folder.name, `${id}.jsonl`));
    const last = entries.findLast(
      (entry) => entry.type === "assistant" && textOf({ ...entry, type: "message" }, "assistant"),
    );
    if (!last) continue;
    return {
      text: textOf({ ...last, type: "message" }, "assistant")!,
      error: last.isApiErrorMessage === true,
    };
  }
}

export async function codexReply(cwd: string, since: number) {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const days = [0, 1].map((offset) => {
    const day = new Date(Date.now() - offset * 86_400_000);
    return join(
      root,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"),
      String(day.getDate()).padStart(2, "0"),
    );
  });
  const files = (
    await Promise.all(
      days.map(async (dir) =>
        (await names(dir, ".jsonl"))
          .filter((name) => name.startsWith("rollout-"))
          .map((name) => join(dir, name)),
      ),
    )
  ).flat();
  let found: { at: number; text: string } | undefined;
  for (const file of files) {
    const entries = await lines(file);
    const meta = entries.find((entry) => entry.type === "session_meta");
    if (!object(meta?.payload) || meta.payload.cwd !== cwd) continue;
    const at = Date.parse(String(meta.payload.timestamp));
    if (!(at >= since) || (found && found.at > at)) continue;
    const done = entries.findLast(
      (entry) =>
        entry.type === "event_msg" &&
        object(entry.payload) &&
        entry.payload.type === "task_complete" &&
        typeof entry.payload.last_agent_message === "string",
    );
    if (done && object(done.payload)) found = { at, text: String(done.payload.last_agent_message) };
  }
  return found?.text;
}
