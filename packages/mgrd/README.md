# mgrd

The manager's local event store. Every external event reaches the manager through one ingress: an HTTP endpoint on `127.0.0.1` that accepts only [CloudEvents 1.0](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md) in [structured JSON mode](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode).

## Why it looks like this

- Connectors are existing open-source tools (Bento, beeper-bridge). A single standard envelope means each one only needs an HTTP output, with no adapter here.
- Deduplication follows the CloudEvents rule that `source` + `id` identifies an event: the first copy is kept and later copies are acknowledged without change. Connectors can therefore resend after a restart without keeping their own delivery state.
- An event whose `time` is in the future is not ready until then. That is the whole implementation of scheduled wake-ups, so there is no separate timer type.
- Binary mode and batches are not accepted; no connector in use sends them.
- The store is SQLite in WAL mode, so the manager and the CLI can read while the daemon writes. Node's built-in `node:sqlite` avoids a native dependency.
- The ingress binds to loopback only and has no authentication. Exposing it beyond the machine is out of scope.

## Run as a launch agent (macOS)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>mgrd</string>
  <key>ProgramArguments</key>
  <array><string>NODE</string><string>CHECKOUT/packages/mgrd/src/main.ts</string></array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>LOG_FILE</string>
</dict>
</plist>
```

Replace `NODE`, `CHECKOUT` and `LOG_FILE` with absolute paths, save it under `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`.
