import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isEventTime } from "../../mgrd/src/validation.ts";

export type CloudEvent = {
  specversion: "1.0";
  id: string;
  source: "github";
  type: string;
  time: string;
  subject?: string;
  reason?: string;
  bot?: boolean;
  mentionsme?: boolean;
  data: Record<string, unknown>;
};

export type Response = { status: number; headers: Map<string, string>; body: unknown };
export type Paths = { ingress: string; checkpoint: string; connected: string };
type Facts = Pick<CloudEvent, "bot" | "mentionsme">;

const source = "github";
const endpoint = "/notifications?all=false&participating=true";
const fallbackInterval = 60;

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? { ...value } : {};
}

export function parseResponse(stdout: string): Response {
  const [head, ...chunks] = stdout.replace(/\r\n/g, "\n").split("\n\n");
  const [statusLine, ...lines] = head.split("\n");
  const status = Number(/^HTTP\/\S+\s+(\d+)/.exec(statusLine)?.[1]);
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  let body: unknown;
  if (status >= 200 && status < 300) {
    try {
      body = JSON.parse(chunks.join("\n\n"));
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      throw new Error("Invalid JSON in GitHub response");
    }
  }
  return { status, headers, body };
}

function get(path: string, modified?: string) {
  return new Promise<Response>((resolve, reject) => {
    const flags = modified ? ["-H", `If-Modified-Since: ${modified}`] : [];
    execFile(
      "gh",
      ["api", "--hostname", "github.com", "-i", ...flags, path],
      { encoding: "utf8", timeout: 25_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        let response: Response;
        try {
          response = parseResponse(stdout);
        } catch (cause) {
          reject(new Error(`${cause instanceof Error ? cause.message : String(cause)} (${path})`));
          return;
        }
        const ok = response.status >= 200 && response.status < 300;
        if (!Number.isFinite(response.status))
          reject(new Error(`GitHub request failed (network, timeout or authentication) (${path})`));
        else if (error && ok) reject(new Error(`GitHub request did not complete (${path})`));
        else resolve(response);
      },
    );
  });
}

function checked(response: Response, path: string) {
  if (response.status >= 200 && response.status < 300) return response.body;
  throw new Error(`GitHub request failed (status ${response.status}) (${path.split("?")[0]})`);
}

function apiPath(url: unknown) {
  if (typeof url !== "string" || !URL.canParse(url)) return;
  const target = new URL(url);
  if (target.origin === "https://api.github.com") return target.pathname + target.search;
}

function pollInterval(headers: Map<string, string>) {
  const value = Number(headers.get("x-poll-interval"));
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483 ? value : fallbackInterval;
}

export function prose(markdown: string) {
  const kept: string[] = [];
  let fence: string | undefined;
  let previousBlank = true;
  let inCode = false;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const blank = line.trim() === "";
    if (fence) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = undefined;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (open && !(open[0] === "`" && line.slice(line.indexOf(open) + open.length).includes("`"))) {
      fence = open;
      continue;
    }
    if (/^( {4}|\t)/.test(line) && !blank && (previousBlank || inCode)) {
      inCode = true;
      continue;
    }
    inCode = false;
    previousBlank = blank;
    if (/^ {0,3}>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").replace(/(`+)(?:(?!\1)[\s\S])+?\1/g, "");
}

export function commentFacts(comment: unknown, login: string): Facts {
  const value = record(comment);
  const author = record(value.user);
  const name = text(author.login);
  if (!name) return {};
  const body = text(value.body) ?? "";
  const bot = author.type === "Bot" || /\[bot\]$/i.test(name);
  const unquoted = prose(body);
  const mentionsme =
    name.toLowerCase() !== login.toLowerCase() &&
    new RegExp(`(^|[^a-z\\d_@-])@${login}(?![a-z\\d_-])`, "i").test(unquoted);
  return { bot, mentionsme };
}

export function notificationEvent(value: unknown, facts: Facts): CloudEvent | undefined {
  const item = record(value);
  const id = text(item.id);
  const updated = text(item.updated_at);
  const reason = text(item.reason);
  const repo = text(record(item.repository).full_name);
  if (!id || !isEventTime(updated) || !Number.isFinite(Date.parse(updated)) || !reason || !repo)
    return;
  const subject = record(item.subject);
  const target = apiPath(subject.url)?.match(/^\/repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)$/);
  return {
    specversion: "1.0",
    id: `${id}:${updated}`,
    source,
    type: "com.github.notification",
    time: updated,
    subject: repo,
    reason,
    ...facts,
    data: {
      notification: id,
      kind: text(subject.type),
      title: text(subject.title),
      url: target
        ? `https://github.com/${target[1]}/${target[2] === "pulls" ? "pull" : "issues"}/${target[3]}`
        : undefined,
    },
  };
}

export function connectedEvent(now: Date, baseline?: "missing" | "invalid"): CloudEvent {
  return {
    specversion: "1.0",
    id: `state:connected:${now.toISOString()}`,
    source,
    type: "com.github.bridge.connected",
    time: now.toISOString(),
    data: {
      note: baseline
        ? `The checkpoint was ${baseline}: a new baseline starts now and earlier notifications were not forwarded.`
        : "Notifications read on GitHub while the bridge was down are not collected.",
    },
  };
}

export function failedEvent(
  connectedID: string | undefined,
  reason: string,
  now: Date,
): CloudEvent {
  return {
    specversion: "1.0",
    id: `state:failed:${connectedID ?? "never"}`,
    source,
    type: "com.github.bridge.failed",
    time: now.toISOString(),
    data: {
      reason,
      note: "The bridge restarts automatically; notifications are not collected until a connected event follows.",
    },
  };
}

function readText(file: string) {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function writeText(file: string, value: string) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, value);
  renameSync(temporary, file);
}

export async function post(ingress: string, event: CloudEvent) {
  const response = await fetch(ingress, {
    method: "POST",
    headers: { "Content-Type": "application/cloudevents+json" },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 400) {
    console.error(
      `${new Date().toISOString()} mgrd rejected ${event.id}: ${await response.text()}`,
    );
    return;
  }
  if (response.status !== 200 && response.status !== 201)
    throw new Error(`mgrd answered ${response.status}: ${await response.text()}`);
}

export function createBridge(paths: Paths) {
  let login: string | undefined;
  let modified: string | undefined;
  let connected = false;

  async function self() {
    login ??= text(record(checked(await get("/user"), "/user")).login);
    if (!login || !/^[a-z\d-]+$/i.test(login)) throw new Error("Unexpected GitHub login");
    return login;
  }

  async function facts(item: unknown): Promise<Facts> {
    const path = apiPath(record(record(item).subject).latest_comment_url);
    if (!path) return {};
    const response = await get(path);
    if (response.status === 404 || response.status === 410) return {};
    const content = checked(response, path);
    if (!text(record(record(content).user).login))
      throw new Error(`Unexpected GitHub content (${path.split("?")[0]})`);
    return commentFacts(content, await self());
  }

  async function forward(since: string) {
    const from = new Date(Date.parse(since) - 1000).toISOString();
    let next: string | undefined = `${endpoint}&per_page=100&since=${encodeURIComponent(from)}`;
    const pages = new Set<string>();
    const events: CloudEvent[] = [];
    while (next) {
      if (pages.has(next)) throw new Error("GitHub pagination repeats a page");
      pages.add(next);
      const response = await get(next);
      const body = checked(response, next);
      if (!Array.isArray(body)) throw new Error("Unexpected GitHub notifications response");
      for (const item of body) {
        const event = notificationEvent(item, await facts(item));
        if (!event) throw new Error("Unexpected GitHub notification");
        events.push(event);
      }
      next = apiPath(/<([^>]+)>\s*;\s*rel="next"/i.exec(response.headers.get("link") ?? "")?.[1]);
    }
    events.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    for (const event of events) await post(paths.ingress, event);
    return events.at(-1)?.time;
  }

  async function announce(baseline?: "missing" | "invalid") {
    const event = connectedEvent(new Date(), baseline);
    await post(paths.ingress, event);
    writeText(paths.connected, event.id.slice("state:connected:".length));
    connected = true;
  }

  return async function poll() {
    const since = readText(paths.checkpoint);
    const valid = since !== undefined && Number.isFinite(Date.parse(since));
    if (!valid) modified = undefined;
    const probePath = `${endpoint}&per_page=1`;
    const probe = await get(probePath, modified);
    if (probe.status !== 304) {
      checked(probe, probePath);
      if (valid) {
        const latest = await forward(since);
        if (latest) writeText(paths.checkpoint, latest);
      } else {
        const date = Date.parse(probe.headers.get("date") ?? "");
        await announce(since === undefined ? "missing" : "invalid");
        writeText(
          paths.checkpoint,
          new Date(Number.isFinite(date) ? date : Date.now()).toISOString(),
        );
      }
      modified = probe.headers.get("last-modified");
    }
    if (!connected) await announce();
    return pollInterval(probe.headers);
  };
}

export async function run(paths: Paths): Promise<never> {
  const poll = createBridge(paths);
  for (;;) await sleep((await poll()) * 1000);
}

export async function reportFailure(paths: Paths, reason: string) {
  console.error(`${new Date().toISOString()} ${reason}`);
  await post(paths.ingress, failedEvent(readText(paths.connected), reason, new Date())).catch(
    (error: unknown) => console.error(`${new Date().toISOString()} ${String(error)}`),
  );
}
