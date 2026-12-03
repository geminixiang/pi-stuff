import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Health,
  Seen,
  backoff,
  excerptLimit,
  reconnectDelay,
  toEvent,
  type Message,
} from "../src/collector.ts";
import { label, plist } from "../src/launch-agent.ts";

const since = Date.parse("2026-01-01T00:00:00Z");
const message = (fields: Partial<Message> = {}): Message => ({
  id: "10",
  chatID: "!chat",
  accountID: "slack",
  senderID: "@other",
  senderName: "Other",
  timestamp: "2026-01-01T00:00:01Z",
  type: "TEXT",
  text: "hello",
  ...fields,
});

test("converts a new channel message into a slack work event", () => {
  const event = toEvent(
    message({ mentions: ["@me"], linkedMessageID: "9" }),
    { title: "general", type: "group" },
    new Set(["@me"]),
    since,
    new Seen(),
  );
  assert.equal(event?.id, "slack:!chat:10");
  assert.equal(event?.source, "slack");
  assert.equal(event?.kind, "work");
  assert.deepEqual(JSON.parse(event!.content), {
    chat: "general",
    chatType: "channel",
    sender: "Other",
    mentionsMe: "yes",
    threadReply: true,
    at: "2026-01-01T00:00:01Z",
    messageType: "TEXT",
    text: "hello",
    open: { focus: "POST http://127.0.0.1:23373/v1/focus", chatID: "!chat", messageID: "10" },
  });
});

test("labels direct messages and mention certainty", () => {
  const self = new Set(["@me"]);
  const read = (fields: Partial<Message>, s = self) =>
    JSON.parse(
      toEvent(message(fields), { title: "Other", type: "single" }, s, since, new Seen())!.content,
    );
  assert.equal(read({}).chatType, "dm");
  assert.equal(read({}).mentionsMe, "unknown");
  assert.equal(read({ mentions: ["@someone"] }).mentionsMe, "no");
  assert.equal(read({ mentions: ["@room"] }).mentionsMe, "room");
  assert.equal(read({ mentions: ["@me"] }, new Set()).mentionsMe, "unknown");
  assert.equal(read({}).threadReply, false);
});

test("truncates the excerpt", () => {
  const text = "x".repeat(excerptLimit + 10);
  const content = JSON.parse(
    toEvent(message({ text }), undefined, new Set(), since, new Seen())!.content,
  );
  assert.equal(content.text, `${"x".repeat(excerptLimit)}…`);
  assert.equal(content.chatType, "unknown");
});

test("drops duplicates, edits, deletions, old and own messages", () => {
  const seen = new Seen();
  const self = new Set<string>();
  assert.ok(toEvent(message(), undefined, self, since, seen));
  assert.equal(toEvent(message({ text: "edited" }), undefined, self, since, seen), undefined);
  assert.equal(
    toEvent(
      message({ id: "11", editedTimestamp: "2026-01-01T00:00:02Z" }),
      undefined,
      self,
      since,
      seen,
    ),
    undefined,
  );
  assert.equal(
    toEvent(message({ id: "12", isDeleted: true }), undefined, self, since, seen),
    undefined,
  );
  assert.equal(
    toEvent(message({ id: "13", timestamp: "2025-12-31T23:59:59Z" }), undefined, self, since, seen),
    undefined,
  );
  assert.equal(
    toEvent(message({ id: "14", timestamp: undefined }), undefined, self, since, seen),
    undefined,
  );
  assert.equal(
    toEvent(message({ id: "15", senderID: "@me", isSender: true }), undefined, self, since, seen),
    undefined,
  );
  assert.ok(self.has("@me"));
  assert.equal(
    toEvent(message({ id: "16", senderID: "@me" }), undefined, self, since, seen),
    undefined,
  );
});

test("bounds the duplicate set", () => {
  const seen = new Seen(2);
  assert.ok(seen.add("a"));
  assert.ok(seen.add("b"));
  assert.ok(seen.add("c"));
  assert.ok(seen.add("a"));
  assert.equal(seen.add("c"), false);
});

test("backs off exponentially with jitter and a cap", () => {
  assert.equal(reconnectDelay(0), 0);
  assert.equal(reconnectDelay(1, 0), backoff.initialMs);
  assert.equal(reconnectDelay(3, 0), 4 * backoff.initialMs);
  assert.equal(
    reconnectDelay(3, 1),
    Math.round(4 * backoff.initialMs * (1 - backoff.jitterFactor)),
  );
  assert.equal(reconnectDelay(50, 0), backoff.maximumMs);
});

test("reports a persistent failure once and its recovery once", () => {
  const health = new Health(1000);
  assert.equal(health.failure("down", 0), undefined);
  assert.equal(health.success(500), undefined);
  assert.equal(health.failure("down", 1000), undefined);
  const down = health.failure("Beeper unreachable", 2000);
  assert.equal(down?.id, "slack:collector:down:2000");
  assert.equal(down?.source, "slack");
  assert.match(down!.content, /Beeper unreachable/);
  assert.equal(health.failure("again", 9000), undefined);
  assert.equal(health.success(10_000)?.id, "slack:collector:up:10000");
  assert.equal(health.success(11_000), undefined);
});

test("generates a KeepAlive launch agent with absolute paths", () => {
  const xml = plist("/opt/node", "/repo/main.ts", "/logs/a&b.log");
  assert.match(xml, new RegExp(`<string>${label}</string>`));
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /<string>\/opt\/node<\/string>\s*<string>\/repo\/main.ts<\/string>/);
  assert.match(xml, /a&amp;b\.log/);
});
