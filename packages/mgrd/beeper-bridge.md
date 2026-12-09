# beeper-bridge

Translates [Beeper Desktop API](https://developers.beeper.com/desktop-api/) message events into CloudEvents and posts them to the [mgrd](README.md) ingress. It is a bridge: it does not filter, classify or decide. It carries the facts a subscriber classifies on (`subject` is the chat title; `network`, `chattype`, `sender` and `mentionsme` are extension attributes) and a reference in `data`, so the manager reads details back through Beeper MCP.

## Why it looks like this

- Push is only available through the [Desktop API WebSocket](https://developers.beeper.com/desktop-api/websocket-experimental/); Beeper MCP has no resource subscriptions. The bridge subscribes to every chat of every account.
- Deduplication is the ingress's: `source` is `beeper` and `id` is `<chat>:<message>`, and mgrd keeps the first event per pair, so edits, reactions and resent upserts collapse without bridge state.
- Delivery is at-most-once with no replay. Beeper also re-sends `message.upserted` for old messages when they are read, edited or reacted to, so messages timestamped before the process started are not translated. A `connected` event marks each start, so the gap since the previous Beeper event is visible to the manager.
- On any failure, including mgrd being unreachable, the bridge posts one `failed` event if it can and exits; restarting is the service manager's job. The failed event ID is the time of the last `connected` event, kept in `PROFILE/mgrd/beeper-bridge-connected` because the bridge no longer shares a journal with the queue. A restart loop during one outage therefore produces one event, and the next outage after a successful connection produces a new one. Only an outage before the first connection ever is keyed `never`. There is no retry queue: messages that arrive while mgrd is down are inside the gap that the next `connected` event marks.
- An event that mgrd rejects as invalid (400) is logged and skipped, so one malformed message does not restart the bridge.
- `mentionsme` compares the message's `mentions` with the user IDs of the connected accounts.
- The token is read from the login keychain (service `beeper-desktop-api`, account `$USER`).

## Run as a launch agent (macOS)

Run this bridge on one host only, even when several hosts run a manager and their own [mgrd](README.md); otherwise every host collects the same notifications. pi-manager does not install bridges. Use the executable and profile selected for mgrd.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>SERVICE_NAME.beeper-bridge</string>
  <key>ProgramArguments</key>
  <array><string>MGRD</string><string>beeper-bridge</string></array>
  <key>EnvironmentVariables</key><dict><key>PI_CODING_AGENT_DIR</key><string>PROFILE</string></dict>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>LOG_FILE</string>
</dict>
</plist>
```

Replace `SERVICE_NAME` with the output of `mgrd service-name`. Replace `MGRD`, `PROFILE` and `LOG_FILE` with absolute paths, save it under `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`.
