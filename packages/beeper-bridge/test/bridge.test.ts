import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../../mgrd/src/store.ts";
import {
  connectedEvent,
  excerptLimit,
  failedEvent,
  lastConnected,
  messageEvent,
  rememberConnected,
} from "../src/bridge.ts";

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
  assert.ok(event);
  assert.equal(event.data.excerpt, "QC: Alice <1> & 'ok'");
});

test("message events are CloudEvents with the facts a subscriber classifies on", () => {
  const event = messageEvent(
    { ...message, mentions: [{ id: "u-self" }] },
    { title: "General", network: "Slack", type: "group" },
    new Set(["u-self"]),
  );
  assert.deepEqual(event, {
    specversion: "1.0",
    id: "c1:m1",
    source: "beeper",
    type: "com.beeper.message",
    time: message.timestamp,
    subject: "General",
    network: "Slack",
    chattype: "group",
    sender: "Ann",
    mentionsme: true,
    data: { account: "a1", chat: "c1", message: "m1", excerpt: "hi there" },
  });
  assert.equal(
    messageEvent({ ...message, timestamp: "2023-02-29T01:02:03Z" }, undefined),
    undefined,
  );
  assert.equal(messageEvent({ ...message, mentions: ["u-other"] }, undefined)?.mentionsme, false);
  assert.equal(
    messageEvent(
      { ...message, mentions: ["@slackgo_t1-u1:beeper.local"] },
      undefined,
      new Set(["t1-u1"]),
    )?.mentionsme,
    true,
  );
  const long = messageEvent({ ...message, text: "x".repeat(500), isSender: true }, undefined);
  assert.ok(long);
  assert.equal(long.sender, "me");
  assert.equal(long.data.excerpt, `${"x".repeat(excerptLimit)}…`);
});

test("the ingress accepts every event and collapses edits and resends", () => {
  const store = openStore(":memory:");
  const add = (event: object | undefined) => {
    assert.ok(event);
    return store.add(JSON.stringify(event));
  };
  assert.ok(add(messageEvent(message, undefined)));
  assert.equal(add(messageEvent({ ...message, text: "edited" }, undefined)), undefined);
  const connected = connectedEvent(new Date("2026-01-01T00:00:00Z"));
  assert.ok(add(connected));
  assert.ok(add(failedEvent(undefined, "closed", new Date())));
  assert.equal(add(failedEvent(undefined, "closed again", new Date())), undefined);
  assert.ok(add(failedEvent("2026-01-01T00:00:00.000Z", "closed", new Date())));
  assert.equal(add(failedEvent("2026-01-01T00:00:00.000Z", "closed", new Date())), undefined);
  store.close();
});

test("each outage is reported once, across restarts, keyed by the last connection", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "beeper-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "state", "connected");
  const store = openStore(":memory:");
  const restartAndFail = () =>
    store.add(
      JSON.stringify(
        failedEvent(lastConnected(file), "Beeper Desktop is not reachable", new Date()),
      ),
    );
  assert.ok(restartAndFail());
  assert.equal(restartAndFail(), undefined);
  rememberConnected(file, connectedEvent(new Date("2026-01-01T00:00:00Z")));
  assert.ok(restartAndFail());
  assert.equal(restartAndFail(), undefined);
  assert.equal(restartAndFail(), undefined);
  rememberConnected(file, connectedEvent(new Date("2026-01-02T00:00:00Z")));
  assert.ok(restartAndFail());
  assert.deepEqual(
    (store.db.prepare("SELECT id FROM events ORDER BY seq").all() as { id: string }[]).map(
      ({ id }) => id,
    ),
    [
      "state:failed:never",
      "state:failed:2026-01-01T00:00:00.000Z",
      "state:failed:2026-01-02T00:00:00.000Z",
    ],
  );
  store.close();
});
