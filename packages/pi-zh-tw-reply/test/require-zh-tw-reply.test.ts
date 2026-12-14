import assert from "node:assert/strict";
import { test } from "node:test";
import activate, { needsRewrite } from "../extensions/index.ts";

test("checks prose, not code or URLs", () => {
  for (const text of [
    "Deployment finished.",
    "这个软件已经更新。",
    "Hello\n```\n繁體中文",
    "````\n```\nhello\n````\nUpdate complete.",
  ])
    assert.equal(needsRewrite(text), true, text);
  for (const text of [
    "更新完成。",
    "皇后已到。",
    "更新 API：`简体` https://example.test/test\n~~~ts\nconst v = '简体';\n~~~",
    "```sh\necho hello\n```",
    "~~~sh\necho hello",
    "`` `hello` ``",
    "https://example.test",
    "",
  ])
    assert.equal(needsRewrite(text), false, text);
});

test("requests one visible continuation and fails open", () => {
  const handlers = new Map();
  activate({ on: (name: string, handler: unknown) => handlers.set(name, handler) } as never);
  const reply = (content: unknown[], stopReason = "stop") =>
    handlers.get("agent_end")({ messages: [{ role: "assistant", content, stopReason }] });
  const end = (outcome = "completed", contextMessages: unknown[] = []) =>
    handlers.get("agent_before_settle")({ outcome, entries: [], context: { contextMessages } });
  const english = [{ type: "text", text: "Done." }];
  reply(english);
  const result = end();
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].customType, "require-zh-tw-reply");
  assert.equal(result.entries[0].display, true);
  handlers.get("agent_start")();
  reply(english);
  assert.equal(
    end("completed", [
      { role: "custom", customType: "require-zh-tw-reply" },
      { role: "assistant" },
    ]),
    undefined,
  );
  handlers.get("agent_settled")();
  for (const reason of ["error", "aborted"]) {
    reply(english, reason);
    assert.equal(end(), undefined);
  }
  reply([{ type: "toolCall" }]);
  assert.equal(end(), undefined);
  reply([null]);
  assert.equal(end(), undefined);
  reply(english);
  assert.equal(end("failed"), undefined);
  assert.equal(end().continue, true);
});
