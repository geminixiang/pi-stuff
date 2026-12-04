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

Each manager is a named subscriber with its own rules and cursor, under `/subscriptions/<name>/`. Several managers can run on one machine, and like separate [Kafka consumer groups](https://kafka.apache.org/documentation/#intro_concepts_and_terms) or separate [CloudEvents subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md), every subscriber reads every event and acknowledges on its own; which manager cares about what is expressed in its rules, not in routing code. Sharing one cursor was not an option: whichever session pulled first would take the events from the other.

`GET …/events` waits until there are events after the cursor and returns each with that subscriber's level; `POST …/ack` with `{"seq": n}` moves the cursor. The first `PUT …/rules` for a new name creates the subscriber with its cursor after the events already stored, so a new manager is not flooded with history. `manager` always exists, so the first manager needs no setup. Unknown names answer 404 rather than being created on read, so a typo cannot open a cursor nobody consumes.

Levels come from rules, not from bridges. `PUT …/rules` stores a list of `{"level": "urgent" | "general" | "low", "filter": …}` where the filter uses the [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md#3241-filter-dialects) dialects `exact`, `prefix`, `all` and `any` over context and extension attributes. The first matching rule wins and anything else is general, so an unexpected event is never silenced. Rules are local data in `state.db` because they name the user's own channels; they are not part of this repository. Rules are evaluated in code when events are read; the other dialects have no use yet. Change rules through `PUT`, not by editing `state.db`: mgrd is the only writer, and the endpoint validates what it stores.

Filters have no `not`, so exceptions go first. A bridge reports the user's own messages too (`sender` is `me` for Beeper), so a rule list that makes direct messages urgent should start with one that makes the user's own messages low, and a bridge failure must be matched before the catch-all for its source, or the outage notice would be silenced:

```json
[
  { "level": "low", "filter": { "exact": { "sender": "me" } } },
  {
    "level": "urgent",
    "filter": {
      "any": [{ "exact": { "chattype": "single" } }, { "exact": { "mentionsme": true } }]
    }
  },
  { "level": "urgent", "filter": { "exact": { "type": "com.beeper.bridge.failed" } } },
  { "level": "low", "filter": { "exact": { "source": "beeper" } } }
]
```

## Measuring interruptions

The point of the levels is how often the user is interrupted, and rules change over time, so the numbers are recorded when they happen instead of being recomputed: an event's level is stored the first time it is read (`classified`), and the subscriber reports each turn it opens or steers into with its acknowledgement (`turns`). The `daily` view gives, per local day and subscriber, the turns opened (`turns`, the interruptions), urgent events steered into a running turn (`steers`), and the events of each level:

```sh
sqlite3 ~/.local/share/manager/state.db 'SELECT * FROM daily'
```

The user is one person, so the interruption count is the sum over subscribers for a day. Each subscriber's level is kept separately because their rules differ.

## Known limits

- One session per subscriber name: two sessions using the same name would split that cursor's events between them.
- Two managers whose rules both make an event urgent each open a turn. Rules should give urgent levels only to the manager responsible; there is no cross-subscriber suppression until the `daily` numbers show double interruptions.
- Events are acknowledged once the subscriber hands them to its session. General and low events that no turn has picked up yet stay in that session if the user starts another one.

## Schema upgrades

The schema version is SQLite's `user_version`. Opening an older database upgrades it in one transaction, using SQLite's [table rebuild procedure](https://www.sqlite.org/lang_altertable.html#otheralter) because a `CHECK` or primary key cannot be altered in place; rows recorded before subscribers had names belong to `manager`. Back up before restarting mgrd on new code (`sqlite3 state.db ".backup state.db.bak"`): an older mgrd cannot read the upgraded schema, so going back means restoring the backup or rebuilding the old tables from the `manager` rows.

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
