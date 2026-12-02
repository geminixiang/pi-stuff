import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("collector is off by default, queues notices after start, and stops at shutdown", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-inbox-command-"));
  const state = join(dir, "seen");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const savedPath = process.env.PATH;
  const savedState = process.env.GH_NOTIF_STATE;
  process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
  process.env.GH_NOTIF_STATE = state;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedState === undefined) delete process.env.GH_NOTIF_STATE;
    else process.env.GH_NOTIF_STATE = savedState;
  });
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env node
const path = process.argv.at(-1);
const items = ${JSON.stringify([notification("review", "review_requested"), notification("update", "comment")])};
process.stdout.write('HTTP/2.0 200 OK\\r\\nX-Poll-Interval: 60\\r\\n\\r\\n' + JSON.stringify(path.includes('per_page=100') ? items : []));
`,
    { mode: 0o700 },
  );
  const hooks = new Map<string, () => Promise<void>>();
  let command: ((args: string, context: { hasUI: boolean }) => Promise<void>) | undefined;
  const notices: Parameters<ReturnType<typeof createQueue>>[0][] = [];
  const pi = {
    on: hooks.set.bind(hooks),
    registerCommand(name: string, spec: { handler: typeof command }) {
      assert.equal(name, "gh-inbox");
      command = spec.handler;
    },
  };
  registerGitHubInbox(pi as unknown as ExtensionAPI, (notice) => notices.push(notice));
  const ctx = { hasUI: false };
  assert.ok(command);
  await command("status", ctx);
  await assert.rejects(readFile(state, "utf8"), { code: "ENOENT" });
  assert.equal(notices.length, 0);
  await command("start", ctx);
  await command("start", ctx);
  try {
    for (let i = 0; notices.length < 2 && i < 100; i++) await wait(15);
    assert.deepEqual(
      notices.map((notice) => notice.level),
      ["urgent", "digest"],
    );
    assert.match(notices[0].content, /https:\/\/github.com\/example\/project\/pull\/2/);
  } finally {
    await hooks.get("session_shutdown")?.();
  }
  assert.equal((await readFile(state, "utf8")).trim().split("\n").length, 2);
});
