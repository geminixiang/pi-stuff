# beeper-bridge

Translates [Beeper Desktop API](https://developers.beeper.com/desktop-api/) message events into CloudEvents and posts them to the [mgrd](../mgrd) ingress. It is a bridge: it does not filter, classify or decide. It carries the facts a subscriber classifies on (`subject` is the chat title; `network`, `chattype`, `sender` and `mentionsme` are extension attributes) and a reference in `data`, so the manager reads details back through Beeper MCP.

## Why it looks like this

- Push is only available through the [Desktop API WebSocket](https://developers.beeper.com/desktop-api/websocket-experimental/); Beeper MCP has no resource subscriptions. The bridge subscribes to every chat of every account.
- Deduplication is the ingress's: `source` is `beeper` and `id` is `<chat>:<message>`, and mgrd keeps the first event per pair, so edits, reactions and resent upserts collapse without bridge state.
- Delivery is at-most-once with no replay. Beeper also re-sends `message.upserted` for old messages when they are read, edited or reacted to, so messages timestamped before the process started are not translated. A `connected` event marks each start, so the gap since the previous Beeper event is visible to the manager.
- On any failure, including mgrd not accepting a post, the bridge posts one `failed` event if it can and exits; restarting is the service manager's job. The failed event ID is tied to the `connected` event of the same process, or `never` before the first one, so a restart loop reports an outage once. There is no retry queue: messages that arrive while mgrd is down are inside the gap that the next `connected` event marks.
- `mentionsme` compares the message's `mentions` with the user IDs of the connected accounts.
- The token is read from the login keychain (service `beeper-desktop-api`, account `$USER`).

## Run as a launch agent (macOS)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>beeper-bridge</string>
  <key>ProgramArguments</key>
  <array><string>NODE</string><string>CHECKOUT/packages/beeper-bridge/src/main.ts</string></array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>LOG_FILE</string>
</dict>
</plist>
```

Replace `NODE`, `CHECKOUT` and `LOG_FILE` with absolute paths, save it under `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`.
