# mgrd

mgrd is a local, single-writer event log. Bridges report facts as [structured JSON CloudEvents](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode); subscribers decide which facts matter. The unauthenticated listener is loopback-only: a local process can publish, change rules or advance a cursor. Do not forward it to an untrusted network. An event is data, not authority to act.

## Executable HTTP contract

From this package run `node contract/run.mjs node contract/ts-server.mjs`. To test another implementation, replace `node contract/ts-server.mjs` with its test server command.

[The cases](contract/run.mjs) are the wire examples. The runner starts the supplied foreground command directly, appending a private state directory as its last argument. Bind to an OS-assigned IPv4 loopback port, then print the base URL on its own first stdout line; use stderr for logs. Restart cases reuse only that directory. The command must not discover, install or control services. [The TS launcher](contract/ts-server.mjs) supplies the current ingress and store; a replacement supplies its own launcher without changing the cases. Storage faults, rollback, schema refusal and metric accounting remain implementation tests, not privileges granted to the HTTP client.

**Ingress.** Reject missing or mistyped required CloudEvents 1.0 attributes. If supplied, time must be an actual [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339#section-5.7) instant within the store's 35-byte limit, not a date normalized by a permissive parser. Leap seconds use UTC insertion dates, including when expressed with an offset; maintain these dates from [IERS Bulletin C](https://www.iers.org/IERS/EN/Publications/Bulletins/bulletins.html). Size limits count UTF-8 bytes. Rule documents and event envelopes allow at most 64 nested JSON objects or arrays, counting the root as one; scalar leaves add no depth. This gives parsers a shared boundary independent of runtime stack size.

**Delivery.** A producer uncertain whether a write succeeded retries the same source and ID: the first copy wins, even if a retry carries different data. A subscription starts at the log tip and has its own cursor, not a competing claim on a shared queue. Sequence numbers order events; they need not be consecutive. Backlog counts log entries after the cursor, not just matches. Use one consumer per name: two readers can both see the same unacknowledged event. Two names can classify it differently and both open turns.

**Rules and levels.** As in [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md), no match means no delivery. The first match wins; put exceptions before any catch-all. Match top-level event attributes, not paths inside the payload. Within an `exact` or `prefix` clause all attributes must match; exact operands are strings, numbers, booleans or null (never objects or arrays); prefixes apply to strings. Compose clauses with `all`, `any` or `not`. The subscriber interprets urgent (wake or steer), general (next natural turn) and low (record without interrupting); instructions and worker model selection belong to the subscriber, not the router.

**Progress and retry.** A pull can consume an unmatched prefix, but cannot skip past its first unacknowledged match. Its first classification sticks across retries. An unclassified tail ahead of the cursor uses current rules; an edit never replays consumed history. Ack is cumulative: send the last delivered sequence only after handoff. Only sequences above this cursor and at or below this subscription’s delivered high-water mark can advance it. A duplicate, older or undelivered-range ack returns 400 without advancing or recording a turn. If the reply was lost, check the subscription cursor before resending; a committed handoff must not be delivered to Pi again. Counts measure interruptions, not successful work. There is no atomic commit with the consuming session: a crash after handoff but before ack can replay; a crash after ack but before session persistence can lose the handoff.

**Subscription lifetime.** Create-only rules protect an existing owner's configuration. Renaming transfers settings, cursor and history together. Only an exact self-owner condition follows the name: changing a prefix or another subscription would silently reroute someone else's events. Delete forgets this consumer, not the shared events. Pollers on the old name must learn it is gone rather than wait forever.

**Failure and upgrade.** A malformed operation (400, including an ahead ack), unsupported method (405), oversize body (413) or wrong media type (415) needs a caller fix, not a retry loop. Missing subscriptions (404) are not created by reading; a naming conflict (409) or lost create race (412) must not overwrite state. Store failures (500) are not bad input; a lost response does not prove the write failed. Error prose is diagnostic, not a client interface.

SQLite schema version 4 is current. Only an empty, uninitialized database may be initialized; refuse unknown versions before changing journal mode. For an incompatible upgrade stop writers, back up consistent state, convert it once and switch services and consumers together. Do not add a legacy reader. Smoke-test delivery and ack, not just stored rules. Roll back code and matching data together; restart subscribers after restoring an older cursor. A lock wait in today's synchronous store can stall other requests.

## Windows IPC trust boundary

Use a profile that only its owner or a trusted administrator can modify. Windows named pipes have a shared namespace: an ACL on the real listener controls its clients, but a name is not proof of who is listening. The daemon restricts its state directory and pipe to the current user, binds a fresh credential-derived pipe name and atomically publishes the credential in that directory. Node and Go use that private file as the only trust anchor for TLS on the pipe before sending HTTP. They do not use public roots, a previously cached key or TCP if the file cannot be read. Do not publish or transfer the credential with a database backup; a new process creates a fresh one. Processes running under the **same SID** and administrators able to take ownership are outside this isolation boundary.

## Porting requirements

The TS daemon implements the strict wire contract above; run the same cases against Go without a legacy mode. Deferring urgent ack on provider error remains a separate Pi consumer change, not something the daemon can infer. For self-update, the Go service must compare SHA-256 of the installed executable’s bytes. That is not the TS source fingerprint or a change to its identity algorithm.

The [Go binary](go/) runs `serve`, `beeper-bridge` and `github-bridge` as separate foreground processes. Both bridges post over the profile socket; their connection markers and GitHub checkpoint stay with that profile. A bridge failure exits only that process. The server scopes its endpoint, state and supervisor name to the canonical `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). On macOS and Linux the database stays under the profile, but the HTTP socket uses a short, user-private directory so its address fits even for long profile paths. `mgrd service-name` prints the label to use when installing a supervisor. An exclusive profile lock outlives the listener, so another instance cannot take over while requests are draining. It does not register a service. Only `mgrd contract STATE_DIR` binds ephemeral loopback TCP for the shared test runner. The TS clients and installers below have not switched. A separate test directory once still created a subscription in the live log and restarted the live service: changing just the database or the port would not prevent both failures. Two directories must install/start independently; stopping or updating one must leave the other's process and cursor unchanged. Do not fall back to a global address or label. This is analogous to [Chromium's per-user-data-directory singleton](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/process_singleton.h), not one singleton per machine.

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
