# pi-slack-collector

Collects new Slack messages from [Beeper Desktop API](https://developers.beeper.com/desktop-api/) and appends them to the `pi-eventloop` queue as `source: "slack"` work events.

## Why it looks like this

- It is a standalone process, not a Pi extension. The queue file is the contract, so collection keeps running while Pi reloads or restarts, and the extension stays a consumer only.
- Beeper is used read-only. The collector never sends, reacts, or marks read; acknowledging an event only acknowledges local delivery.
- It subscribes to every Slack chat. Beeper cannot subscribe to "mentions me" or "threads I joined", and its mention and reply fields are incomplete, so `mentionsMe` is `unknown` when the field is missing and `threadReply` only means Beeper reported a reply link. Volume control is left to the event loop's per-source backlog summary until real traffic shows it is insufficient.
- Beeper WebSocket delivery is at-most-once with no replay, and `message.upserted` also fires for edits and reactions. Only messages first seen with a timestamp after the collector started are queued; anything sent while it was disconnected is not collected, and the recovery event names that window.
- Failures (Beeper not running, rejected token, Slack account not connected, dropped socket) reconnect with exponential backoff and jitter, following [RFC 6455 §7.2.3](https://www.rfc-editor.org/rfc/rfc6455#section-7.2.3) and Chromium's [`BackoffEntry`](https://chromium.googlesource.com/chromium/src/+/main/net/base/backoff_entry.h). A failure that persists past a grace period produces one event, and recovery produces one more, so an outage does not keep waking the manager.
- The token is read from the login keychain (service `beeper-desktop-api`, account `$USER`) on every connect, so rotating it needs no restart.

## Install as a launch agent (macOS)

```sh
node packages/pi-slack-collector/src/launch-agent.ts > ~/Library/LaunchAgents/io.github.geminixiang.pi-slack-collector.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.github.geminixiang.pi-slack-collector.plist
```

The plist pins the Node binary and script that generated it. Regenerate it after moving the checkout or upgrading Node, then `launchctl bootout` and bootstrap again.
