import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createGitHubInbox,
  parseResponse,
  registerGitHubInbox,
} from "../extensions/github-inbox.ts";
import { lockGitHubInbox } from "../extensions/github-inbox-lock.ts";
import type { createQueue } from "../extensions/queue.ts";

const lastModified = "Thu, 01 Jan 2026 12:00:00 GMT";
const probe = "/notifications?all=false&participating=true&per_page=1";

function reply(status: number, body?: unknown, headers = "") {
  return parseResponse(
    `HTTP/2.0 ${status}\r\n${headers}\r\n${body === undefined ? "" : JSON.stringify(body)}`,
  );
}

function notification(id: string, reason: string, updated_at = "2026-01-01T12:00:00Z") {
  return {
    id,
    reason,
    updated_at,
    repository: { full_name: "example/project" },
    subject: {
      title: id,
      url: "https://api.github.com/repos/example/project/pulls/2",
      latest_comment_url: `https://api.github.com/comments/${id}`,
    },
  };
}

test("polls participating notifications with since, honors headers, and preserves the seen file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "seen");
  const original = "old|2026-01-01T00:00:00Z\n";
  await writeFile(state, original);
  let probes = 0;
  const poll = createGitHubInbox(state, async (path, _signal, modified) => {
    if (path === probe) {
      probes++;
      if (probes === 1) {
        assert.equal(modified, undefined);
        return reply(200, [], `X-Poll-Interval: 83\r\nLast-Modified: ${lastModified}\r\n`);
      }
      assert.equal(modified, lastModified);
      return probes === 2 ? reply(401, undefined, "X-Poll-Interval: 90\r\n") : reply(304);
    }
    if (path === "/user") return reply(200, { login: "sample-user" });
    if (path.startsWith("/comments/")) {
      const id = path.split("/").at(-1);
      return reply(200, {
        user: { login: id === "bot" ? "helper[bot]" : "another-user" },
        body: id === "agent" ? "Agent-drafted reminder: @sample-user" : "Hi @sample-user",
      });
    }
    if (path === "/notifications?page=2") return reply(200, [notification("comment", "comment")]);
    assert.match(
      path,
      /^\/notifications\?all=false&participating=true&per_page=100&since=2025-12-31T23%3A59%3A59\.000Z$/,
    );
    return reply(
      200,
      [
        notification("review", "review_requested"),
        notification("assigned", "assign"),
        notification("human", "mention"),
        notification("bot", "mention"),
        notification("agent", "mention"),
        notification("self", "author"),
        notification("old", "assign", "2026-01-01T00:00:00Z"),
      ],
      'Link: <https://api.github.com/notifications?page=2>; rel="next"\r\n',
    );
  });
  const signal = new AbortController().signal;
  const first = await poll(signal);
  assert.equal(first.error, undefined);
  assert.equal(first.interval, 83);
  assert.deepEqual(
    first.notices.map(({ id, level }) => [id, level]),
    [
      ["review", "urgent"],
      ["assigned", "urgent"],
      ["human", "urgent"],
      ["bot", "digest"],
      ["agent", "digest"],
      ["self", "digest"],
      ["comment", "digest"],
    ],
  );
  assert.equal(first.notices[0].url, "https://github.com/example/project/pull/2");
  const seen = await readFile(state, "utf8");
  assert.ok(seen.startsWith(original));
  assert.equal(seen.split("\n").filter((line) => line.startsWith("old|")).length, 1);
  assert.match(seen, /^self\|2026-01-01T12:00:00Z$/m);
  assert.deepEqual(await poll(signal), {
    interval: 90,
    notices: [],
    error: "GitHub request failed (status 401)",
  });
  assert.deepEqual(await poll(signal), { interval: 60, notices: [], error: undefined });
  assert.equal(await readFile(state, "utf8"), seen);
});

test("reconciles current items before checkpointing and watches from the pre-list boundary on restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-baseline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "seen");
  const signal = new AbortController().signal;
  const item = { state: "open", title: "Needs review", html_url: "https://github.com/example/project/pull/2" };
  const get = async (path: string) => {
    if (path === probe) return reply(200, [], `Date: ${lastModified}\r\n`);
    if (path === "/user") return reply(200, { login: "example-user" });
    if (path.startsWith("/search/issues")) return reply(200, { total_count: 1, items: [item] });
    assert.match(path, /since=2026-01-01T11%3A59%3A59/);
    return reply(200, [notification("old", "assign", "2026-01-01T11:59:59Z"), notification("new", "assign")]);
  };
  const poll = createGitHubInbox(state, get);
  const failed = await poll(signal, () => { throw new Error("delivery failed"); });
  assert.equal(failed.error, "delivery failed");
  await assert.rejects(readFile(state), { code: "ENOENT" });
  const first = await poll(signal);
  assert.equal(first.notices.length, 1);
  assert.match(first.notices[0].content ?? "", /assigned, review requested, mentioned/);
  assert.match(await readFile(state, "utf8"), /^checkpoint\|2026-01-01T12:00:00.000Z$/m);
  const restarted = await createGitHubInbox(state, get)(signal);
  assert.deepEqual(restarted.notices.map(({ id }) => id), ["new"]);
});

test("drops notices from ignored owners but still marks them seen", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-ignore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "seen");
  const ignore = join(dir, "ignore");
  await writeFile(state, "checkpoint|2026-01-01T00:00:00.000Z\n");
  await writeFile(ignore, "# weekend\nExample\n");
  const other = { ...notification("kept", "assign"), repository: { full_name: "acme/tool" } };
  const get = async (path: string) => {
    if (path === probe) return reply(200, [], `Last-Modified: ${lastModified}\r\n`);
    return reply(200, [notification("dropped", "assign"), other]);
  };
  const poll = () => createGitHubInbox(state, get, ignore)(new AbortController().signal);
  const result = await poll();
  assert.deepEqual(result.notices.map(({ id }) => id), ["kept"]);
  assert.match(await readFile(state, "utf8"), /^dropped\|2026-01-01T12:00:00Z$/m);
  await writeFile(ignore, "");
  await writeFile(state, "checkpoint|2026-01-01T00:00:00.000Z\n");
  assert.deepEqual((await poll()).notices.map(({ id }) => id), ["dropped", "kept"]);
});

function session(id: string) {
  const events = new EventEmitter();
  const notices: Parameters<ReturnType<typeof createQueue>>[0][] = [];
  const messages: string[] = [];
  const context = {
    hasUI: true,
    sessionManager: { getSessionId: () => id },
    ui: { notify: (message: string) => messages.push(message) },
  };
  const hooks = new Map<string, (event: unknown, ctx: typeof context) => Promise<void> | void>();
  let command: ((args: string, ctx: typeof context) => Promise<void>) | undefined;
  const pi = {
    events,
    on: hooks.set.bind(hooks),
    registerCommand(name: string, spec: { handler: typeof command }) {
      assert.equal(name, "gh-inbox");
      command = spec.handler;
    },
  };
  registerGitHubInbox(pi as unknown as ExtensionAPI, (notice) => notices.push(notice));
  const handler = command;
  assert.ok(handler);
  return {
    notices,
    messages,
    async role(role?: string, name?: string) {
      const stopping: Promise<unknown>[] = [];
      events.emit("pi-stuff:role", { role, name, waitUntil: (done: Promise<unknown>) => stopping.push(done) });
      await Promise.all(stopping);
    },
    startup: () => hooks.get("session_start")?.({}, context),
    shutdown: () => hooks.get("session_shutdown")?.({}, context),
    run: (args: string) => handler(args, context),
  };
}

test("an undefined name is the default inbox owner; switching to another name releases the lock", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-command-"));
  const state = join(dir, "gh-notif-seen.txt");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const savedPath = process.env.PATH;
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedHome = process.env.HOME;
  const legacy = join(dir, ".pi", "gh-notif-seen.txt");
  await mkdir(join(dir, ".pi"));
  await writeFile(legacy, "old|2026-01-01T00:00:00Z\n");
  process.env.HOME = dir;
  process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
  });
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env node
const path = process.argv.at(-1);
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(state)} + '.requests', path + '\\n');
const stage = fs.readFileSync(${JSON.stringify(state)} + '.stage', 'utf8');
const items = ${JSON.stringify([notification("review", "review_requested"), notification("update", "comment")])};
if (stage === 'reload') for (const item of items) { item.updated_at = '2026-01-02T12:00:00Z'; }
process.stdout.write('HTTP/2.0 200 OK\\r\\nX-Poll-Interval: 60\\r\\n\\r\\n' + JSON.stringify(path.includes('per_page=100') ? items : []));
`,
    { mode: 0o700 },
  );
  await writeFile(`${state}.stage`, "startup");
  const worker = session("worker");
  const manager = session("manager");
  const contender = session("contender");
  const ready = async (count: number) => {
    for (let i = 0; manager.notices.length < count && i < 200; i++) await wait(15);
    assert.equal(manager.notices.length, count);
  };
  try {
    await worker.startup();
    await worker.role("manager", "project");
    await worker.run("status");
    assert.match(worker.messages.at(-1) ?? "", /only collected by the manager subscription.*gh CLI/);
    await assert.rejects(readdir(`${state}.lock`), { code: "ENOENT" });
    await assert.rejects(readFile(`${state}.requests`, "utf8"), { code: "ENOENT" });
    await assert.rejects(readFile(state, "utf8"), { code: "ENOENT" });

    manager.role("manager");
    await manager.startup();
    await ready(2);
    assert.equal(JSON.parse(await readFile(state + ".migration.json", "utf8")).source, legacy);
    assert.deepEqual(
      manager.notices.map(({ customType, level }) => [customType, level]),
      [
        ["github", "urgent"],
        ["github", "digest"],
      ],
    );
    await contender.startup();
    contender.role("manager");
    await contender.run("status");
    assert.match(contender.messages.at(-1) ?? "", /waiting for the seen-file lock/);
    await contender.shutdown();
    assert.equal(contender.notices.length, 0);

    await manager.role("manager", "project");
    await assert.rejects(readdir(`${state}.lock`), { code: "ENOENT" });
    await manager.run("status");
    assert.match(manager.messages.at(-1) ?? "", /only collected by the manager subscription/);
    await writeFile(`${state}.stage`, "reload");
    await manager.role("manager");
    await ready(4);
    assert.equal(worker.notices.length, 0);
    assert.equal((await readFile(`${state}.requests`, "utf8")).trim().split("\n").length, 4);
  } finally {
    await Promise.all([worker.shutdown(), manager.shutdown(), contender.shutdown()]);
  }
});

test("the seen-file lock allows only one contender to take over an exited owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "seen");
  const lock = `${state}.lock`;
  const previous = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(previous.status, 0);
  await mkdir(lock);
  await writeFile(
    join(lock, `${previous.pid}-deadbeef`),
    JSON.stringify({ pid: previous.pid, sessionId: "exited" }),
  );
  const winners = await Promise.all([lockGitHubInbox(state, "a"), lockGitHubInbox(state, "b")]);
  assert.equal(winners.filter(Boolean).length, 1);
  const [file] = await readdir(lock);
  const owner = JSON.parse(await readFile(join(lock, file), "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.sessionId, winners[0] ? "a" : "b");
  assert.equal(await lockGitHubInbox(state, "c"), undefined);
  await (winners[0] ?? winners[1])?.();
  const next = await lockGitHubInbox(state, "next");
  assert.ok(next);
  await next();
});

async function isolated(t: { after(fn: () => unknown): void }, agentDir: (dir: string) => string) {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-error-"));
  const saved = { path: process.env.PATH, agent: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
  process.env.HOME = dir;
  process.env.PATH = `${dir}${delimiter}${saved.path ?? ""}`;
  process.env.PI_CODING_AGENT_DIR = agentDir(dir);
  t.after(async () => {
    for (const [key, value] of [["PATH", saved.path], ["PI_CODING_AGENT_DIR", saved.agent], ["HOME", saved.home]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "gh"), "#!/bin/sh\necho 'gh: authentication required' >&2\nexit 1\n", { mode: 0o700 });
  await writeFile(join(dir, "file"), "");
  return dir;
}

async function firstNotice(manager: ReturnType<typeof session>) {
  for (let i = 0; !manager.notices.length && i < 200; i++) await wait(15);
  return manager.notices[0];
}

test("a polling error is queued as a bridge state event", async (t) => {
  await isolated(t, (dir) => dir);
  const manager = session("manager");
  try {
    manager.role("manager");
    await manager.startup();
    const notice = await firstNotice(manager);
    assert.match(notice?.eventId ?? "", /^github:state:failed:\d{4}-[^:]+:\d\d:\d\d\.\d+Z$/);
    assert.match(notice.summary, /GitHub inbox/);
  } finally {
    await manager.shutdown();
  }
});

test("a collector crash is queued as an event, not only shown in the UI", async (t) => {
  await isolated(t, (dir) => join(dir, "file", "agent"));
  const manager = session("manager");
  try {
    manager.role("manager");
    await manager.startup();
    const notice = await firstNotice(manager);
    assert.match(notice?.eventId ?? "", /^github:state:failed:.+Z:stopped$/);
    assert.match(manager.messages.at(-1) ?? "", /GitHub inbox stopped/);
  } finally {
    await manager.shutdown();
  }
});
