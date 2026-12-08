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

Each manager is a named subscriber with its own rules and cursor. Following [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md), only matching events are delivered. The first matching rule sets the level, so put exceptions before broader rules. Keep priority and routing in the subscriber's rules, not in the bridges.

Create or change rules only through `PUT /subscriptions/<name>/rules`, which validates them. Do not edit the database directly. Create a new name through its first successful PUT; it starts with new events, not the existing log. Put a catch-all last if a subscriber should receive everything. The built-in subscriber gets one on upgrade so existing routing does not change.

To receive everything from GitHub except repositories owned by `example`, use this rule list without a catch-all. The trailing slash matches the whole owner name in the `owner/repo` subject.

```json
[
  {
    "level": "general",
    "filter": {
      "all": [
        { "exact": { "source": "github" } },
        { "not": { "prefix": { "subject": "example/" } } }
      ]
    }
  }
]
```

How a subscriber handles each level is stored with its rules, as optional `urgent`, `general` and `low` text under `GET`/`PUT /subscriptions/<name>/instructions`, so there is one place to read and change it. mgrd never reads it; it belongs to the subscriber, which the CloudEvents Subscriptions resource has no field for, so it sits beside `rules` as another sub-resource rather than in `config`, which is for the subscription manager. A PUT replaces all three and needs an existing subscription; `{}` clears them. `GET /subscriptions` shows whether each name has any.

## Measuring interruptions

`turns` and `daily` are proxies for interruptions, not proof that the user was looking. Rule updates never replay events at or behind the cursor; undelivered events ahead of it use the rules in effect when they are delivered, including a previously scanned batch tail or events queued while the subscriber was offline. Unacknowledged deliveries keep their original level on retry. A valid acknowledgement can be retried and counts a turn or steer only when it advances the cursor. An acknowledgement rejected with 400 is an operational error, not a transient failure to retry. To find overlapping urgent routing, look for the same event marked urgent under multiple names in `classified`.

Renaming a subscription moves its rules, instructions, cursor, classifications and turns to the new name in one transaction. The CloudEvents Subscriptions API treats a subscription ID as immutable, so this is an action under the subscription, like `ack`, rather than an update of the resource. In the same transaction, every `exact` condition in the renamed subscription's own rules whose `owner` equals the old name is changed to the new name, because pi-manager and pi-bg-bash stamp the new name on the next report and an unmatched event moves the cursor past it. Nothing else in the rules is rewritten: mgrd does not guess what a prefix or another attribute that happens to contain the name means. `GET /subscriptions` lists every subscription with its cursor and the number of events after it.

`DELETE /subscriptions/<name>` removes a subscription with its rules, instructions, cursor, classifications and turns in one transaction, as the CloudEvents Subscriptions API deletes a subscription by ID, so a name used for a test or retired does not stay in the list and in the metrics. Events stay, because they belong to the log, not to a subscriber. A long poll on the name ends with 404. A later PUT under the same name starts a new subscription with new events. A session still using the name receives nothing, so turn its manager mode off first.

## Known limits

- Use one session per subscriber name. Two active sessions using the same name can both receive the same event and independently open a turn, even though only the first acknowledgement counts toward the metric.
- If two names both make an event urgent, each can open a turn. Assign urgent rules to the manager responsible rather than relying on cross-subscriber suppression.
- Acknowledgement means an event reached the session, not that a turn already processed it.
- SQLite uses a synchronous busy timeout: while it waits for a lock, mgrd cannot handle other requests.

## Schema upgrades

Back up before restarting on newer code. mgrd migrates older databases in a transaction and refuses to open a newer schema. The subscription-filter upgrade leaves the tables intact; a rollback to the named-subscriber release does not require restoring stale data. Its implicit fallback does mean nonmatching events will be delivered again. If you restore an older database backup, restart each manager’s Pi session or cycle `/manager off` then `/manager on <name>` with the same name to discard acknowledgements from the newer database. The instructions upgrade (schema 3) adds the column and copies the handling text pi-eventloop used to hardcode into a `manager` that existed before the upgrade; other names start without any. To revert it, stop mgrd, back up, run `ALTER TABLE subscription DROP COLUMN instructions; PRAGMA user_version = 2;` with `sqlite3`, then start the older release. Validate a deployment with `GET /subscriptions/<name>/events` and a matching event; `GET /subscriptions/<name>/rules` only returns stored data, which may not be usable for delivery.

## Running it

Every host that runs a manager session runs its own mgrd, because worker and background-job reports from that host reach the manager only through it. Bridges are different: each one (Beeper, GitHub) runs on one host only, so the same outside notification is not collected twice; install them by hand on that host.

[pi-manager](../pi-manager) installs mgrd on the first `/manager on <name>` that finds nothing listening on the port. It says what it is about to install and where before writing anything, never overwrites an existing service of the same name, and starts it. The service runs the mgrd of the pi-stuff copy it was loaded from, with the `node` found on `PATH` that leads to the running executable rather than its versioned install path, so upgrading Node through a package manager does not break the service. A failed step is shown with the service manager's own message and where its log is; the same `/manager on <name>` tries again. mgrd stays running: it uses almost no CPU while idle, so there is no socket activation or idle shutdown.

`GET /` reports when this mgrd started and a hash of the code it loaded (`src/code.ts`). pi-manager compares that hash with the mgrd code of its own copy. When they differ, or an older mgrd does not know `GET /`, it restarts mgrd through the service manager, so a package update takes effect without a version setting. Panes that notice the same update together restart it once: a lock file next to the database, named after the running instance, lets the first pane restart it while the others wait for the new instance. If the restarted mgrd still runs different code, its service points at another copy of pi-stuff; pi-manager says so and leaves the service alone.

A new name gets its first rule with a conditional `PUT` (`If-None-Match: *`), which mgrd answers with 412 when the subscription already exists, so rules someone wrote in the meantime are never replaced. A new database starts without any subscription; only a database upgraded from the single-subscriber release keeps its `manager`.

The service files, as pi-manager writes them (source: `packages/pi-manager/extensions/service.ts`); to install by hand, replace `NODE`, `MAIN` (`packages/mgrd/src/main.ts`) and `HOME` with absolute paths.

macOS, `~/Library/LaunchAgents/mgrd.plist`, then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/mgrd.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>mgrd</string>
  <key>ProgramArguments</key>
  <array><string>NODE</string><string>MAIN</string></array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>HOME/Library/Logs/mgrd.log</string>
</dict>
</plist>
```

Linux, `~/.config/systemd/user/mgrd.service`, then `systemctl --user enable --now mgrd.service` (and `loginctl enable-linger` to run it without a login); `%` and `$` in paths are written as `%%` and `$$`:

```ini
[Unit]
Description=mgrd manager event store

[Service]
ExecStart="NODE" "MAIN"
Restart=always

[Install]
WantedBy=default.target
```

Windows: a Task Scheduler task `mgrd` for the current user only, so an account without administrator rights can register it, started at logon with restart on failure every minute and `StopExisting` so a restart replaces the running instance; register it with `schtasks /Create /TN mgrd /XML <file>` and start it with `schtasks /Run /TN mgrd`. The generated XML is in the source above. Task Scheduler restarts a task that fails, which is not quite launchd's `KeepAlive`: an mgrd that exits cleanly is not restarted until the next logon.

Verified: on macOS the same LaunchAgent runs in daily use. The automatic install and restart run in tests against an injected command runner on every platform. They have not been run against a real launchd, systemd or Task Scheduler, so Linux and Windows remain unverified.
