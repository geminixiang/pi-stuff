# beeper-bridge

Translates [Beeper Desktop API](https://developers.beeper.com/desktop-api/) message events into the manager event queue of [pi-eventloop](../pi-eventloop). It is a bridge: it does not filter, classify or decide. The manager reads details back through Beeper MCP using `ref`.

## Why it looks like this

- Push is only available through the [Desktop API WebSocket](https://developers.beeper.com/desktop-api/websocket-experimental/); Beeper MCP has no resource subscriptions. The bridge subscribes to every chat of every account.
- Deduplication is the queue's: an event ID is `beeper:<chat>:<message>`, and the queue keeps the first record per ID, so edits, reactions and resent upserts collapse without bridge state.
- Delivery is at-most-once with no replay. Beeper also re-sends `message.upserted` for old messages when they are read, edited or reacted to, so messages timestamped before the process started are not translated. A `connected` event marks each start, so the gap since the previous Beeper event is visible to the manager.
- On any failure the bridge writes one `failed` event and exits; restarting is the service manager's job. The failed event ID is tied to the latest `connected` event, so an outage is reported once however often the process restarts.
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
