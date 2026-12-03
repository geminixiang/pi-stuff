import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { enqueue, latest, pending } from "../../pi-eventloop/extensions/queue.ts";
import { connectedEvent, excerptLimit, failedEvent, messageEvent } from "../src/bridge.ts";

const message = {
  id: "m1",
  chatID: "c1",
  accountID: "a1",
  senderName: "Ann",
  timestamp: "2026-01-01T00:00:00Z",
  text: "hi\n there",
};

test("excerpts are plain text", () => {
  const event = messageEvent(
    {
      ...message,
      text: '<blockquote><p>QC:<br>\n<a href="https://example.com/x">Alice</a> &lt;1&gt; &amp; &#39;ok&#x27;</p></blockquote>',
    },
    undefined,
  );
  assert.equal(event.content, "unknown · unknown · Ann: QC: Alice <1> & 'ok'");
});

test("message events carry a reference and a bounded excerpt", () => {
  const event = messageEvent(message, { title: "General", network: "Slack" });
  assert.equal(event.id, "beeper:c1:m1");
  assert.deepEqual(event.ref, { account: "a1", chat: "c1", message: "m1" });
  assert.equal(event.time, message.timestamp);
  assert.equal(event.content, "Slack · General · Ann: hi there");
  const long = messageEvent({ ...message, text: "x".repeat(500), isSender: true }, undefined);
  assert.equal(long.content, `unknown · unknown · me: ${"x".repeat(excerptLimit)}…`);
});

test("edits and resends collapse into the first event", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "beeper-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "q.jsonl");
  enqueue(messageEvent(message, undefined), file);
  enqueue(messageEvent({ ...message, text: "edited" }, undefined), file);
  assert.equal(pending(file).length, 1);
});

test("a failure is reported once per connection", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "beeper-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "q.jsonl");
  const report = () => {
    const id = latest("beeper:state:connected:", file)?.slice("beeper:state:connected:".length);
    enqueue(failedEvent(id, "closed", new Date()), file);
  };
  report();
  report();
  enqueue(connectedEvent(new Date("2026-01-01T00:00:00Z")), file);
  report();
  report();
  assert.deepEqual(
    pending(file).map(({ id }) => id),
    [
      "beeper:state:failed:never",
      "beeper:state:connected:2026-01-01T00:00:00.000Z",
      "beeper:state:failed:2026-01-01T00:00:00.000Z",
    ],
  );
});
