import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { migrateState } from "../../pi-state/migrate.ts";
import { reconcileGitHub } from "./github-baseline.ts";
import { lockGitHubInbox } from "./github-inbox-lock.ts";
import { cleanText } from "./lib.ts";
import type { createQueue } from "./queue.ts";

const endpoint = "/notifications?all=false&participating=true";
const fallbackInterval = 60;
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const oneLine = (value: string) => cleanText(value).replace(/\s+/g, " ").trim();

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? { ...value } : {};
}

export function parseResponse(stdout: string) {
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

type Request = (
  path: string,
  signal: AbortSignal,
  lastModified?: string,
) => Promise<ReturnType<typeof parseResponse>>;

const request: Request = async (path, signal, modified) => {
  const flags = modified ? ["-H", `If-Modified-Since: ${modified}`] : [];
  const { error, stdout } = await new Promise<{ error: Error | null; stdout: string }>(
    (resolve) => {
      execFile(
        "gh",
        ["api", "--hostname", "github.com", "-i", ...flags, path],
        {
          encoding: "utf8",
          timeout: 25_000,
          signal,
          maxBuffer: 8 * 1024 * 1024,
        },
        (error, stdout) => resolve({ error, stdout }),
      );
    },
  );
  signal.throwIfAborted();
  const response = parseResponse(stdout);
  if (error && response.status >= 200 && response.status < 300)
    throw new Error("GitHub request did not complete");
  return response;
};

function apiPath(url: unknown) {
  if (typeof url !== "string") return;
  try {
    const target = new URL(url);
    if (target.origin === "https://api.github.com") return target.pathname + target.search;
  } catch {}
}

function checked(response: ReturnType<typeof parseResponse>) {
  if (response.status >= 200 && response.status < 300) return response.body;
  throw new Error(
    Number.isFinite(response.status)
      ? `GitHub request failed (status ${response.status})`
      : "GitHub request failed (network, timeout or authentication)",
  );
}

function pollInterval(headers: Map<string, string>) {
  const value = Number(headers.get("x-poll-interval"));
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483 ? value : fallbackInterval;
}

const seenPath = () => join(getAgentDir(), "gh-notif-seen.txt");
const ignoredOwnersPath = () => join(getAgentDir(), "gh-notif-ignore.txt");

async function readIgnoredOwners(path: string) {
  const content = await readFile(path, "utf8").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return "";
    throw cause;
  });
  return new Set(
    content
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*/, "").trim().toLowerCase())
      .filter(Boolean),
  );
}

const ownerOf = (repo: string) => repo.split("/")[0]?.toLowerCase() ?? "";

type Notice = {
  id: string;
  eventId: string;
  level: "urgent" | "digest";
  summary: string;
  reason: string;
  time?: string;
  url?: string;
  content?: string;
};
const cursorPrefix = "checkpoint|";

export function createGitHubInbox(
  state = seenPath(),
  get: Request = request,
  ignored = ignoredOwnersPath(),
) {
  const bot = /\[bot\]$/i;
  const agent = /agent[- ]drafted|generated with |follow[- ]?up reminder/i;
  let login: string | undefined;
  let modified: string | undefined;

  async function directMention(subject: Record<string, unknown>, signal: AbortSignal) {
    const path = apiPath(subject.latest_comment_url);
    if (!path) return false;
    const comment = record(checked(await get(path, signal)));
    const author = record(comment.user);
    const name = text(author.login);
    const body = text(comment.body);
    if (!name || !body || author.type === "Bot" || bot.test(name) || agent.test(body)) return false;
    login ??= text(record(checked(await get("/user", signal))).login);
    if (!login || !/^[a-z\d-]+$/i.test(login) || login.toLowerCase() === name.toLowerCase())
      return false;
    const unquoted = body.replace(/```[\s\S]*?```|`[^`\n]*`|^>.*$/gm, "");
    return new RegExp(`(^|[^a-z\\d_@-])@${login}(?![a-z\\d_-])`, "i").test(unquoted);
  }

  return async (signal: AbortSignal, deliver: (notices: Notice[]) => void = () => {}) => {
    const notices: Notice[] = [];
    let interval = fallbackInterval;
    let error: string | undefined;
    try {
      const existing = await readFile(state, "utf8").catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return "";
        throw cause;
      });
      const seen = new Set(existing.split(/\r?\n/));
      const ignoredOwners = await readIgnoredOwners(ignored);
      let checkpoint = 0;
      let baseline = 0;
      for (const entry of seen) {
        const separator = entry.indexOf("|");
        if (separator < 1) continue;
        const time = Date.parse(entry.slice(separator + 1));
        if (!Number.isFinite(time)) continue;
        if (entry.startsWith(cursorPrefix)) baseline = Math.max(baseline, time);
        checkpoint = Math.max(checkpoint, time);
      }
      if (!checkpoint) modified = undefined;
      const startedAt = Date.now();
      const probe = await get(`${endpoint}&per_page=1`, signal, modified);
      interval = pollInterval(probe.headers);
      if (probe.status === 304) return { interval, notices, error };
      checked(probe);
      const timestamp = probe.headers.get("last-modified");
      if (timestamp && timestamp === modified) return { interval, notices, error };
      const keys: string[] = [];
      if (!checkpoint) {
        const serverTime = Date.parse(probe.headers.get("date") ?? "");
        const start = Math.floor((Number.isFinite(serverTime) ? serverTime : startedAt) / 1000) * 1000;
        login ??= text(record(checked(await get("/user", signal))).login);
        if (!login) throw new Error("GitHub did not return the current login");
        const items = (
          await reconcileGitHub(login, start, async (path) => checked(await get(path, signal)))
        ).filter(({ url }) => !ignoredOwners.has(ownerOf(new URL(url).pathname.slice(1))));
        if (items.length) {
          const summary = `GitHub inbox reconciliation: ${items.length} open items need review`;
          const content = [summary, ...items.map(({ title, reasons, url }) => `- [${reasons.join(", ")}] ${oneLine(title)} — ${url}`)].join("\n");
          const id = `github:baseline:${createHash("sha256").update(content).digest("hex")}`;
          notices.push({ id, eventId: id, level: "urgent", summary, reason: "reconciliation", content });
        }
        keys.push(cursorPrefix + new Date(start).toISOString());
      }
      const since = encodeURIComponent(new Date(Math.max(checkpoint - 1000, baseline - 1000)).toISOString());
      let next: string | undefined = checkpoint ? `${endpoint}&per_page=100&since=${since}` : undefined;
      const pages = new Set<string>();
      while (next && !pages.has(next)) {
        pages.add(next);
        const response = await get(next, signal);
        const body = checked(response);
        if (!Array.isArray(body)) throw new Error("Unexpected GitHub notifications response");
        for (const value of body) {
          const item = record(value);
          const id = text(item.id);
          const updated = text(item.updated_at);
          const reason = text(item.reason);
          if (!id || !updated || !reason || !(Date.parse(updated) >= baseline)) continue;
          const key = `${id}|${updated}`;
          if (seen.has(key)) continue;
          seen.add(key);
          keys.push(key);
          const repo = text(record(item.repository).full_name) ?? "";
          if (ignoredOwners.has(ownerOf(repo))) continue;
          const subject = record(item.subject);
          let urgent = reason === "review_requested" || reason === "assign";
          if (reason === "mention") {
            try {
              urgent = await directMention(subject, signal);
            } catch (cause) {
              signal.throwIfAborted();
              error ??= `Mention details unavailable; kept in digest (${cause instanceof Error ? cause.message : String(cause)})`;
            }
          }
          const target = apiPath(subject.url)?.match(
            /^\/repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)$/,
          );
          const url = target
            ? `https://github.com/${target[1]}/${target[2] === "pulls" ? "pull" : "issues"}/${target[3]}`
            : undefined;
          const title = text(subject.title) ?? "";
          notices.push({
            id,
            eventId: `github:${key}`,
            reason,
            time: updated,
            url,
            level: urgent ? "urgent" : "digest",
            summary: oneLine(
              `GitHub [${reason}] ${repo}${target ? ` #${target[3]}` : ""} ${title}`,
            ),
          });
        }
        next = apiPath(/<([^>]+)>\s*;\s*rel="next"/i.exec(response.headers.get("link") ?? "")?.[1]);
      }
      if (next) throw new Error("Repeated GitHub notifications page");
      signal.throwIfAborted();
      if (notices.length) deliver(notices);
      if (keys.length) {
        await mkdir(dirname(state), { recursive: true });
        signal.throwIfAborted();
        await appendFile(
          state,
          `${existing && !existing.endsWith("\n") ? "\n" : ""}${keys.join("\n")}\n`,
          { mode: 0o600 },
        );
      }
      if (checkpoint && timestamp && Number.isFinite(Date.parse(timestamp))) modified = timestamp;
      return { interval, notices, error };
    } catch (cause) {
      signal.throwIfAborted();
      return {
        interval,
        notices: [],
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  };
}

export function registerGitHubInbox(pi: ExtensionAPI, enqueue: ReturnType<typeof createQueue>) {
  let context: ExtensionContext | undefined;
  let manager = false;
  let collecting = false;
  let connectedAt = new Date().toISOString();
  let running: { controller: AbortController; done: Promise<void> } | undefined;

  async function stop() {
    const current = running;
    current?.controller.abort();
    await current?.done;
  }

  function report(name: "connected" | "failed", text: string, suffix = "") {
    const summary = oneLine(text);
    enqueue({
      customType: "github",
      level: "digest",
      summary,
      content: summary,
      eventId: `github:state:${name}:${connectedAt}${suffix}`,
      type: "bridge.state",
      time: new Date().toISOString(),
      details: {},
    });
  }

  function start() {
    const ctx = context;
    if (!ctx || !manager || running) return;
    const controller = new AbortController();
    const { signal } = controller;
    const state = seenPath();
    const done = (async () => {
      let release: Awaited<ReturnType<typeof lockGitHubInbox>>;
      while (!signal.aborted) {
        release = await lockGitHubInbox(state, ctx.sessionManager.getSessionId());
        if (release) break;
        await sleep(fallbackInterval * 1000, undefined, { signal, ref: false });
      }
      if (!release) return;
      try {
        if (signal.aborted) return;
        migrateState(join(homedir(), ".pi", "gh-notif-seen.txt"), state);
        const poll = createGitHubInbox(state);
        collecting = true;
        let failing = false;
        while (!signal.aborted) {
          const { interval, error } = await poll(signal, (notices) => {
            for (const { level, summary, content, url, eventId, time, ...details } of notices) {
              enqueue({
                customType: "github",
                level,
                summary,
                content: content ?? (url ? `${summary}\n${url}` : summary),
                reference: url,
                eventId,
                type: "notification",
                time,
                ref: url ? { url } : undefined,
                details,
              });
            }
          });
          if (signal.aborted) break;
          if (error && !failing) report("failed", `GitHub inbox: ${error}`);
          else if (!error && failing) {
            connectedAt = new Date().toISOString();
            report("connected", "GitHub inbox recovered");
          }
          failing = Boolean(error);
          await sleep(interval * 1000, undefined, { signal, ref: false });
        }
      } finally {
        await release();
      }
    })()
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const summary = oneLine(`GitHub inbox stopped: ${String(error)}`);
        if (ctx.hasUI) ctx.ui.notify(summary, "error");
        report("failed", summary, ":stopped");
      })
      .finally(() => {
        collecting = false;
        running = undefined;
        if (signal.aborted) start();
      });
    running = { controller, done };
  }

  pi.events?.on("pi-stuff:role", (state) => {
    if (!state || typeof state !== "object") return;
    manager = "role" in state && state.role === "manager" &&
      (!("name" in state) || state.name === undefined || state.name === "manager");
    if (manager) start();
    else {
      const done = stop();
      if ("waitUntil" in state && typeof state.waitUntil === "function") state.waitUntil(done);
    }
  });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    start();
  });
  pi.on("session_shutdown", async () => {
    context = undefined;
    manager = false;
    await stop();
  });
  pi.registerCommand("gh-inbox", {
    description: "Show the manager GitHub inbox status",
    async handler(_args, ctx) {
      if (!ctx.hasUI) return;
      const status = collecting ? "running" : running ? "waiting for the seen-file lock" : "stopped";
      ctx.ui.notify(manager
        ? `GitHub inbox ${status} in this session.`
        : "GitHub inbox is only collected by the manager subscription. Use gh CLI here.", "info");
    },
  });
}
