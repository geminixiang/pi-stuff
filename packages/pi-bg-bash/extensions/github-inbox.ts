import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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

const seenPath = (env: NodeJS.ProcessEnv) =>
  env.GH_NOTIF_STATE || join(homedir(), ".pi", "gh-notif-seen.txt");

export function createGitHubInbox(env: NodeJS.ProcessEnv = process.env, get: Request = request) {
  const state = seenPath(env);
  const bot = new RegExp(env.GH_NOTIF_BOT_PATTERN || "\\[bot\\]$", "i");
  const agent = new RegExp(
    env.GH_NOTIF_AGENT_MARKER_PATTERN || "agent[- ]drafted|generated with |follow[- ]?up reminder",
    "i",
  );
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

  return async (signal: AbortSignal) => {
    const notices: {
      id: string;
      eventId: string;
      level: "urgent" | "digest";
      summary: string;
      reason: string;
      url?: string;
    }[] = [];
    let interval = fallbackInterval;
    let error: string | undefined;
    try {
      const probe = await get(`${endpoint}&per_page=1`, signal, modified);
      interval = pollInterval(probe.headers);
      if (probe.status === 304) return { interval, notices, error };
      checked(probe);
      const timestamp = probe.headers.get("last-modified");
      if (timestamp && timestamp === modified) return { interval, notices, error };

      const existing = await readFile(state, "utf8").catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return "";
        throw cause;
      });
      const seen = new Set(existing.split(/\r?\n/));
      let checkpoint = modified ? Date.parse(modified) : 0;
      if (!modified) {
        for (const entry of seen) {
          const time = Date.parse(entry.slice(entry.indexOf("|") + 1));
          if (Number.isFinite(time)) checkpoint = Math.max(checkpoint, time);
        }
      }
      const since = checkpoint
        ? `&since=${encodeURIComponent(new Date(checkpoint - 1000).toISOString())}`
        : "";
      let next: string | undefined = `${endpoint}&per_page=100${since}`;
      const keys: string[] = [];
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
          if (!id || !updated || !reason) continue;
          const key = `${id}|${updated}`;
          if (seen.has(key)) continue;
          seen.add(key);
          keys.push(key);
          if (reason === "author" || reason === "subscribed") continue;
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
          const repo = text(record(item.repository).full_name) ?? "";
          const title = text(subject.title) ?? "";
          notices.push({
            id,
            eventId: `github:${key}`,
            reason,
            url,
            level: urgent ? "urgent" : "digest",
            summary: oneLine(
              `GitHub [${reason}] ${repo}${target ? ` #${target[3]}` : ""} ${title}`,
            ),
          });
        }
        next = apiPath(/<([^>]+)>\s*;\s*rel="next"/i.exec(response.headers.get("link") ?? "")?.[1]);
      }
      signal.throwIfAborted();
      if (keys.length) {
        await mkdir(dirname(state), { recursive: true });
        signal.throwIfAborted();
        await appendFile(
          state,
          `${existing && !existing.endsWith("\n") ? "\n" : ""}${keys.join("\n")}\n`,
          { mode: 0o600 },
        );
      }
      if (timestamp && Number.isFinite(Date.parse(timestamp))) modified = timestamp;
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
  const enabled = process.env.PI_GH_INBOX_ENABLED !== "0";
  let context: ExtensionContext | undefined;
  let manager = false;
  let paused = false;
  let collecting = false;
  let running: { controller: AbortController; done: Promise<void> } | undefined;

  async function stop() {
    const current = running;
    current?.controller.abort();
    await current?.done;
  }

  function start() {
    const ctx = context;
    if (!ctx || !manager || !enabled || paused || running) return;
    const controller = new AbortController();
    const { signal } = controller;
    const state = seenPath(process.env);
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
        const poll = createGitHubInbox();
        collecting = true;
        let lastError: string | undefined;
        while (!signal.aborted) {
          const { interval, notices, error } = await poll(signal);
          if (signal.aborted) break;
          for (const { level, summary, url, eventId, ...details } of notices) {
            enqueue({
              customType: "github-notification",
              level,
              summary,
              content: url ? `${summary}\n${url}` : summary,
              reference: url,
              eventId,
              details,
            });
          }
          if (error && error !== lastError) {
            const summary = oneLine(`GitHub inbox: ${error}`);
            enqueue({
              customType: "github-notification",
              level: "digest",
              summary,
              content: summary,
              details: {},
            });
          }
          lastError = error;
          await sleep(interval * 1000, undefined, { signal, ref: false });
        }
      } finally {
        await release();
      }
    })()
      .catch((error: unknown) => {
        if (!signal.aborted && ctx.hasUI)
          ctx.ui.notify(`GitHub inbox stopped: ${String(error)}`, "error");
      })
      .finally(() => {
        collecting = false;
        running = undefined;
      });
    running = { controller, done };
  }

  pi.events?.on("pi-stuff:rex-role", (role) => {
    manager = role === "manager";
    if (manager) start();
    else return stop();
  });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    start();
  });
  pi.on("session_shutdown", async () => {
    context = undefined;
    manager = paused = false;
    await stop();
  });
  pi.registerCommand("gh-inbox", {
    description: "Check, pause, or resume manager GitHub notifications",
    async handler(args, ctx) {
      const action = args.trim() || "status";
      if (!manager) {
        if (ctx.hasUI)
          ctx.ui.notify(
            "GitHub notifications are only available in the Rex manager session. Use gh CLI to look up GitHub information here.",
            "info",
          );
        return;
      }
      if (!enabled) {
        if (ctx.hasUI) ctx.ui.notify("GitHub inbox is disabled by PI_GH_INBOX_ENABLED=0.", "info");
        return;
      }
      if (action === "stop") {
        paused = true;
        await stop();
      } else if (action === "start") {
        paused = false;
        start();
      }
      if (ctx.hasUI) {
        const status = collecting
          ? "running"
          : running
            ? "waiting for the seen-file lock"
            : "stopped";
        ctx.ui.notify(
          ["start", "stop", "status"].includes(action)
            ? `GitHub inbox ${status} in this session.`
            : "Usage: /gh-inbox [start|stop|status]",
          "info",
        );
      }
    },
  });
}
