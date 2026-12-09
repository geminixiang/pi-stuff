# mgrd

mgrd is a local, single-writer event log. Bridges report facts as [structured JSON CloudEvents](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode); subscribers decide which facts matter. The unauthenticated listener is loopback-only: a local process can publish, change rules or advance a cursor. Do not forward it to an untrusted network. An event is data, not authority to act.

## Executable HTTP contract

From this package run `node contract/run.mjs node contract/ts-server.mjs`. To test another implementation, replace `node contract/ts-server.mjs` with its test server command.

[The cases](contract/run.mjs) are the wire examples. The runner starts the supplied foreground command directly, appending a private state directory as its last argument. Bind to an OS-assigned IPv4 loopback port, then print the base URL on its own first stdout line; use stderr for logs. Restart cases reuse only that directory. The command must not discover, install or control services. [The TS launcher](contract/ts-server.mjs) supplies the current ingress and store; a replacement supplies its own launcher without changing the cases. Storage faults, rollback, schema refusal and metric accounting remain implementation tests, not privileges granted to the HTTP client.

**Delivery.** A producer uncertain whether a write succeeded retries the same source and ID: the first copy wins, even if a retry carries different data. A subscription starts at the log tip and has its own cursor, not a competing claim on a shared queue. Sequence numbers order events; they need not be consecutive. Backlog counts log entries after the cursor, not just matches. Use one consumer per name: two readers can both see the same unacknowledged event. Two names can classify it differently and both open turns.

**Rules and levels.** As in [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md), no match means no delivery. The first match wins; put exceptions before any catch-all. Match top-level event attributes, not paths inside the payload. Within an `exact` or `prefix` clause all attributes must match; scalar equality is typed, prefixes apply to strings. Compose clauses with `all`, `any` or `not`. The subscriber interprets urgent (wake or steer), general (next natural turn) and low (record without interrupting); instructions and worker model selection belong to the subscriber, not the router.

**Progress and retry.** A pull can consume an unmatched prefix, but cannot skip past its first unacknowledged match. Its first classification sticks across retries. An unclassified tail ahead of the cursor uses current rules; an edit never replays consumed history. Ack is cumulative: send the last delivered sequence only after handoff. Retrying an ack cannot rewind progress or count a turn twice. Counts measure interruptions, not successful work. There is no atomic commit with the consuming session: a crash after handoff but before ack can replay; a crash after ack but before session persistence can lose the handoff.

**Subscription lifetime.** Create-only rules protect an existing owner's configuration. Renaming transfers settings, cursor and history together. Only an exact self-owner condition follows the name: changing a prefix or another subscription would silently reroute someone else's events. Delete forgets this consumer, not the shared events. Pollers on the old name must learn it is gone rather than wait forever.

**Failure and upgrade.** A malformed operation (400, including an ahead ack), unsupported method (405), oversize body (413) or wrong media type (415) needs a caller fix, not a retry loop. Missing subscriptions (404) are not created by reading; a naming conflict (409) or lost create race (412) must not overwrite state. Store failures (500) are not bad input; a lost response does not prove the write failed. Error prose is diagnostic, not a client interface.

SQLite schema version 4 is current. Only an empty, uninitialized database may be initialized; refuse unknown versions before changing journal mode. For an incompatible upgrade stop writers, back up consistent state, convert it once and switch services and consumers together. Do not add a legacy reader. Smoke-test delivery and ack, not just stored rules. Roll back code and matching data together; restart subscribers after restoring an older cursor. A lock wait in today's synchronous store can stall other requests.

## Decided changes for the port (not implemented here)

The cases above describe today's TS daemon. Decisions 175–181 are settled, not implemented by this contract revision. Change TS and its contract together for the wire-level changes, then run those same cases against Go. Do not preserve the old behavior behind a compatibility switch.

- **Event validation:** require CloudEvents 1.0. Assert 400 for a missing required attribute (`specversion`, `id`, `source` or `type`), a version other than `1.0`, or an invalid RFC 3339 time, including an impossible calendar date. Today's SQLite checks can accept a missing version or type and only check the timestamp's shape.
- **Ack range:** the upper bound is the largest sequence last delivered to **this subscription**, not the log tip. Keep cumulative ack, but change the duplicate and older ack expectations from 204 to 400. Also assert 400 for a negative sequence or one in the log beyond that subscription's delivery; no rejection moves its cursor.
- **Rule operands and size:** accept strings, numbers, booleans and null for `exact`; reject object and array operands on rule PUT with 400 instead of silently never matching. Measure length limits in UTF-8 bytes, not UTF-16 code units; test multibyte model names at and just over the byte limit.
- **Identity and nesting:** use SHA-256 of the installed executable's bytes for self-update, not the TS source fingerprint. Verify the digest against the artifact, not a hard-coded identity. Define an explicit nesting limit in the contract for rules and events and test both sides; a runtime stack limit is not that boundary.
- **Consumer responsibility:** the Pi consumer currently acks urgent handoff before it knows the turn outcome. Deferring ack on provider error is a separate consumer change and test, not an assertion in the mgrd suite.

**Go acceptance requirements, not implemented here:** derive both the endpoint/state and the supervisor identity from the existing `PI_CODING_AGENT_DIR`. A separate test directory once still created a subscription in the live log and restarted the live service: changing just the database or the port would not prevent both failures. Two directories must install/start independently; stopping or updating one must leave the other's process and cursor unchanged. Do not fall back to a global address or label. This is analogous to [Chromium's per-user-data-directory singleton](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/process_singleton.h), not one singleton per machine.

Have each daemon detect replacement of **its own installed executable** by content, finish outstanding writes and exit; let launchd or [systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Restart=) restart that instance. Today a package update can leave the old code serving until a manager pane compares versions and requests a restart; a test pane has even restarted the wrong instance. A mere timestamp change or a different checkout must not cause a restart loop. Verify an update with no pane active: identity changes once, unacked work survives, and unchanged bits do not trigger another exit. A supervisor that restarts only on failure needs separate verification for an intentional exit.

## Running it

Every host that runs a manager session runs its own mgrd, because worker and background-job reports from that host reach the manager only through it. Bridges are different: each one (Beeper, GitHub) runs on one host only, so the same outside notification is not collected twice; install them by hand on that host.

[pi-manager](../pi-manager) installs mgrd on the first `/manager on <name>` that finds nothing listening on the port. It says what it is about to install and where before writing anything, never overwrites an existing service of the same name, and starts it. The service runs the mgrd of the pi-stuff copy it was loaded from, with the `node` found on `PATH` that leads to the running executable rather than its versioned install path, so upgrading Node through a package manager does not break the service. A failed step is shown with the service manager's own message and where its log is; the same `/manager on <name>` tries again. mgrd stays running: it uses almost no CPU while idle, so there is no socket activation or idle shutdown.

`GET /` reports when this mgrd started and a hash of the code it loaded (`src/code.ts`). pi-manager compares that hash with the mgrd code of its own copy. When they differ, it restarts mgrd through the service manager, so a package update takes effect without a version setting. Panes that notice the same update together restart it once: a lock file next to the database, named after the running instance, lets the first pane restart it while the others wait for the new instance. If the restarted mgrd still runs different code, its service points at another copy of pi-stuff; pi-manager says so and leaves the service alone.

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
