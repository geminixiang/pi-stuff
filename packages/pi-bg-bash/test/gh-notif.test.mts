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
  const poll = createGitHubInbox({ GH_NOTIF_STATE: state }, async (path, _signal, modified) => {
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
    role: (role: string) => events.emit("pi-stuff:rex-role", role),
    startup: () => hooks.get("session_start")?.({}, context),
    shutdown: () => hooks.get("session_shutdown")?.({}, context),
    run: (args: string) => handler(args, context),
  };
}

test("only the manager polls or enqueues; reload resumes a paused inbox", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-command-"));
  const state = join(dir, "seen");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const savedPath = process.env.PATH;
  const savedState = process.env.GH_NOTIF_STATE;
  const savedEnabled = process.env.PI_GH_INBOX_ENABLED;
  process.env.PI_GH_INBOX_ENABLED = "1";
  process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
  process.env.GH_NOTIF_STATE = state;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedState === undefined) delete process.env.GH_NOTIF_STATE;
    else process.env.GH_NOTIF_STATE = savedState;
    if (savedEnabled === undefined) delete process.env.PI_GH_INBOX_ENABLED;
    else process.env.PI_GH_INBOX_ENABLED = savedEnabled;
  });
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env node
const path = process.argv.at(-1);
const fs = require('node:fs');
fs.appendFileSync(process.env.GH_NOTIF_STATE + '.requests', path + '\\n');
const stage = fs.readFileSync(process.env.GH_NOTIF_STATE + '.stage', 'utf8');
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
    await worker.run("start");
    worker.role("worker");
    await worker.run("start");
    assert.match(worker.messages.at(-1) ?? "", /only available in the Rex manager session.*gh CLI/);
    await assert.rejects(readdir(`${state}.lock`), { code: "ENOENT" });
    await assert.rejects(readFile(`${state}.requests`, "utf8"), { code: "ENOENT" });
    await assert.rejects(readFile(state, "utf8"), { code: "ENOENT" });

    process.env.PI_GH_INBOX_ENABLED = "0";
    const disabled = session("disabled");
    process.env.PI_GH_INBOX_ENABLED = "1";
    disabled.role("manager");
    await disabled.startup();
    await disabled.run("start");
    assert.match(disabled.messages.at(-1) ?? "", /disabled by PI_GH_INBOX_ENABLED=0/);
    await disabled.shutdown();
    await assert.rejects(readFile(`${state}.requests`, "utf8"), { code: "ENOENT" });

    manager.role("manager");
    await manager.startup();
    await ready(2);
    assert.deepEqual(
      manager.notices.map(({ customType, level }) => [customType, level]),
      [
        ["github-notification", "urgent"],
        ["github-notification", "digest"],
      ],
    );
    await contender.startup();
    contender.role("manager");
    await contender.run("status");
    assert.match(contender.messages.at(-1) ?? "", /waiting for the seen-file lock/);
    await contender.shutdown();
    assert.equal(contender.notices.length, 0);

    await manager.run("stop");
    manager.role("manager");
    await manager.run("status");
    assert.match(manager.messages.at(-1) ?? "", /stopped/);
    await assert.rejects(readdir(`${state}.lock`), { code: "ENOENT" });
    await manager.shutdown();
    await writeFile(`${state}.stage`, "reload");
    await manager.startup();
    manager.role("manager");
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
