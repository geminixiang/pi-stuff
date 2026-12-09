import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TaskStore } from "../../packages/pi-tasks/extensions/task-store.ts";

const execute = promisify(execFile);
function run(command, args, options) {
  const execution = execute(command, args, options);
  execution.child.stdin.end();
  return execution;
}

function acceptAfterRestart(database, id) {
  const manager = new TaskStore(database);
  try {
    const pending = manager.pendingAttempt(id);
    assert.ok(pending);
    assert.ok(manager.acceptAttempt(pending));
    return pending;
  } finally {
    manager.close();
  }
}

function scriptedMessages(seen) {
  return createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url?.split("?")[0] !== "/v1/messages") {
      response.writeHead(404).end();
      return;
    }
    const args = JSON.parse(body);
    const textBlocks = args.messages
      .filter(({ role }) => role === "user")
      .flatMap(({ content }) =>
        typeof content === "string" ? [content] : content.map(({ text }) => text),
      );
    const brief = textBlocks.find((text) => text?.startsWith("handoff-fixture:"));
    if (!brief) {
      response.writeHead(400).end();
      return;
    }
    const [header, identity] = brief.split("\n");
    const who = header.slice("handoff-fixture:".length);
    seen.set(who, JSON.parse(identity));
    const message = {
      id: `msg_${who}`,
      type: "message",
      role: "assistant",
      model: args.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    };
    const text = `result from ${who}`;
    const block = { type: "text", text };
    if (!args.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ...message, content: [block], stop_reason: "end_turn" }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { ...block, text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ]) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
}

async function handoff() {
  const dir = mkdtempSync(join(tmpdir(), "manager-harness-"));
  const database = join(dir, "tasks.db");
  const seen = new Map();
  const server = scriptedMessages(seen);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const piDir = join(dir, "pi");
    mkdirSync(piDir);
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl,
            api: "anthropic-messages",
            apiKey: "fixture-only",
            models: [{ id: "handoff" }],
          },
        },
      }),
    );
    const options = { cwd: dir, timeout: 30000, env: { HOME: dir, PATH: process.env.PATH } };
    const task = new TaskStore(database);
    let current;
    let late;
    try {
      const { id } = task.add({ title: "Isolated harness handoff", status: "running" });
      const previous = task.beginAttempt(id, null);
      assert.ok(previous);
      const prompt = (who, attempt) => `handoff-fixture:${who}\n${JSON.stringify(attempt)}`;
      const pi = await run(
        "pi",
        [
          "--agent-dir",
          piDir,
          "--offline",
          "--model",
          "fixture/handoff",
          "--no-session",
          "--no-extensions",
          "--no-skills",
          "--no-mcp",
          "--no-tools",
          "-p",
          prompt("pi", previous),
        ],
        options,
      );
      late = { attempt: previous, report: pi.stdout.trim() };
      assert.equal(late.report, "result from pi");
      current = task.beginAttempt(id, previous.attempt_id);
      assert.ok(current);
      const claude = await run(
        "claude",
        [
          "-p",
          "--model",
          "claude-sonnet-4-6",
          "--no-session-persistence",
          "--setting-sources",
          "",
          "--strict-mcp-config",
          "--tools",
          "",
          "--",
          prompt("claude", current),
        ],
        {
          ...options,
          env: {
            ...options.env,
            ANTHROPIC_BASE_URL: baseUrl,
            ANTHROPIC_API_KEY: "fixture-only",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
        },
      );
      assert.equal(claude.stdout.trim(), "result from claude");
      assert.deepEqual(
        seen,
        new Map([
          ["pi", previous],
          ["claude", current],
        ]),
      );
      assert.equal(task.recordAttempt(current, claude.stdout.trim()), "recorded");
    } finally {
      task.close();
    }

    const { stdout } = await run(
      process.execPath,
      [fileURLToPath(import.meta.url), "--accept", database, String(current.task_id)],
      options,
    );
    assert.deepEqual(JSON.parse(stdout), { ...current, report: "result from claude" });
    const manager = new TaskStore(database);
    try {
      assert.equal(manager.recordAttempt(late.attempt, late.report), "rejected");
      assert.equal(manager.get(current.task_id).status, "review");
      assert.equal(manager.get(current.task_id).result, "result from claude");
    } finally {
      manager.close();
    }
    console.log("Pi → Claude Code: durable acceptance recovered; late Pi response rejected");
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--accept") {
  console.log(JSON.stringify(acceptAfterRestart(process.argv[3], Number(process.argv[4]))));
} else {
  await handoff();
}
