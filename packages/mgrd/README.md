# mgrd

The manager's local event store. External events reach the manager through one ingress: an HTTP endpoint on `127.0.0.1` that accepts only [CloudEvents 1.0](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md) in [structured JSON mode](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode).

## Why it looks like this

- Connectors are existing tools or small bridges. One standard envelope means each of them only needs an HTTP output and no adapter here.
- Deduplication follows the CloudEvents rule that `source` + `id` identifies an event: the first copy is kept and later copies are answered without change, so a connector can resend after a restart without keeping delivery state. `source` is a short, fixed connector name such as `beeper`; `id` is the source's own stable key without that prefix.
- Validation is SQLite constraints on generated columns rather than code: required attributes must be non-empty strings, optional string attributes must be strings, and `time` must have the RFC 3339 shape with a time zone. The process only checks the media type, the size and that the body is a JSON object.
- `seq` is `AUTOINCREMENT`, so the order the manager reads in never reuses a number, even after rows are deleted.
- mgrd is the only process that opens the database. Readers go through mgrd, which keeps a single writer and lets WAL serve inspection with the `sqlite3` shell.
- Binary mode, batches and authentication are not accepted: no connector sends them and the socket is loopback only. Bridges translate facts and do not classify events; priority belongs to the subscriber.

## Subscription

The manager is the only subscriber, with one cursor. `GET /subscriptions/manager/events` waits until there are events after the cursor and returns each with a level; `POST /subscriptions/manager/ack` with `{"seq": n}` moves the cursor. A new database starts the cursor after the events already stored, so a fresh subscriber is not flooded with history.

Levels come from rules, not from bridges. `PUT /subscriptions/manager/rules` stores a list of `{"level": "urgent" | "general" | "low", "filter": …}` where the filter uses the [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md#3241-filter-dialects) dialects `exact`, `prefix`, `all` and `any` over context and extension attributes. The first matching rule wins and anything else is general, so an unexpected event is never silenced. Rules are local data in `state.db` because they name the user's own channels; they are not part of this repository. Rules are evaluated in code when events are read; the other dialects have no use yet.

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
