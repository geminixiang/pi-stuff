# mgrd

The manager's local event store. External events reach the manager through one ingress: an HTTP endpoint on `127.0.0.1` that accepts only [CloudEvents 1.0](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md) in [structured JSON mode](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode).

## Why it looks like this

- Connectors are existing tools or small bridges. One standard envelope means each of them only needs an HTTP output and no adapter here.
- Deduplication follows the CloudEvents rule that `source` + `id` identifies an event: the first copy is kept and later copies are answered without change, so a connector can resend after a restart without keeping delivery state. `source` is a short, fixed connector name such as `beeper`; `id` is the source's own stable key without that prefix.
- Validation is SQLite constraints on generated columns rather than code: required attributes must be non-empty strings, optional string attributes must be strings, and `time` must have the RFC 3339 shape with a time zone. The process only checks the media type, the size and that the body is a JSON object.
- `seq` is `AUTOINCREMENT`, so the order the manager reads in never reuses a number, even after rows are deleted.
- mgrd is the only process that opens the database. Readers go through mgrd, which keeps a single writer and lets WAL serve inspection with the `sqlite3` shell.
- Binary mode, batches and authentication are not accepted: no connector sends them and the socket is loopback only. Bridges translate facts and do not classify events; priority belongs to the subscriber.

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
