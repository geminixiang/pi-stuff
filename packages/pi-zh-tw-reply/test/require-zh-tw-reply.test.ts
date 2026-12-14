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

test("counts prose rather than quotations and Markdown links", () => {
  for (const reply of [
    'Enable the "測試環境連線服務" feature.',
    "The update is ready.\n  > 這是一段被引用的中文通知，不是回覆正文。",
    "Check 「環境連線狀態」 and 『服務可用性摘要』 before release.",
    "Update ready. [驗收紀錄](https://example.test/check)",
  ])
    assert.equal(needsRewrite(reply), true, reply);
  for (const reply of [
    "已完成檔案更新。API、CLI 與 SDK 均可使用。",
    "好 done",
    "> 這是一段引用。\n「測試結果」『成功』",
    "[English text only](https://example.test)",
  ])
    assert.equal(needsRewrite(reply), false, reply);
  assert.equal(needsRewrite("這是引用的原文：「简体原文」。\n> 这个软件已经更新。"), false);
  assert.equal(needsRewrite("这个软件已经更新。"), true);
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
