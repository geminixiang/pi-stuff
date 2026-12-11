# mgrd

mgrd is a local, single-writer event log. Bridges report facts as [structured JSON CloudEvents](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/bindings/http-protocol-binding.md#32-structured-content-mode); subscribers decide which facts matter. The listener is local to the profile owner. Processes running as that user can publish, change rules or advance a cursor. Do not forward it to an untrusted network. An event is data, not authority to act.

## Executable HTTP contract

Run `node contract/run.ts /path/to/mgrd contract` from this directory. Substitute any implementation’s foreground test command to run the same cases.

[The cases](contract/run.ts) are the wire examples. The runner starts the supplied foreground command directly, appending a private state directory as its last argument. Bind to an OS-assigned IPv4 loopback port, then print the base URL on its own first stdout line; use stderr for logs. Restart cases reuse only that directory. The command must not discover, install or control services. Storage faults, rollback, schema refusal and metric accounting remain implementation tests, not privileges granted to the HTTP client.

**Ingress.** Reject missing or mistyped required CloudEvents 1.0 attributes. If supplied, time must be an actual [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339#section-5.7) instant within the store's 35-byte limit, not a date normalized by a permissive parser. Leap seconds use UTC insertion dates, including when expressed with an offset; maintain these dates from [IERS Bulletin C](https://www.iers.org/IERS/EN/Publications/Bulletins/bulletins.html). Size limits count UTF-8 bytes. Rule documents and event envelopes allow at most 64 nested JSON objects or arrays, counting the root as one; scalar leaves add no depth. This gives parsers a shared boundary independent of runtime stack size.

**Delivery.** A producer uncertain whether a write succeeded retries the same source and ID: the first copy wins, even if a retry carries different data. A subscription starts at the log tip and has its own cursor, not a competing claim on a shared queue. Sequence numbers order events; they need not be consecutive. Backlog counts log entries after the cursor, not just matches. Use one consumer per name: two readers can both see the same unacknowledged event. Two names can classify it differently and both open turns.

**Rules and levels.** As in [CloudEvents Subscriptions](https://github.com/cloudevents/spec/blob/main/subscriptions/spec.md), no match means no delivery. The first match wins; put exceptions before any catch-all. Match top-level event attributes, not paths inside the payload. Within an `exact` or `prefix` clause all attributes must match; exact operands are strings, numbers, booleans or null (never objects or arrays); prefixes apply to strings. Compose clauses with `all`, `any` or `not`. The subscriber interprets urgent (wake or steer), general (next natural turn) and low (record without interrupting); instructions and worker model selection belong to the subscriber, not the router.

**Progress and retry.** A pull can consume an unmatched prefix, but cannot skip past its first unacknowledged match. Its first classification sticks across retries. An unclassified tail ahead of the cursor uses current rules; an edit never replays consumed history. Ack is cumulative: send the last delivered sequence only after handoff. Only sequences above this cursor and at or below this subscription’s delivered high-water mark can advance it. A duplicate, older or undelivered-range ack returns 400 without advancing or recording a turn. If the reply was lost, check the subscription cursor before resending; a committed handoff must not be delivered to Pi again. Counts measure interruptions, not successful work. There is no atomic commit with the consuming session: a crash after handoff but before ack can replay; a crash after ack but before session persistence can lose the handoff.

**Subscription lifetime.** Create-only rules protect an existing owner's configuration. Renaming transfers settings, cursor and history together. Only an exact self-owner condition follows the name: changing a prefix or another subscription would silently reroute someone else's events. Delete forgets this consumer, not the shared events. Pollers on the old name must learn it is gone rather than wait forever.

**Failure and upgrade.** A malformed operation (400, including an ahead ack), unsupported method (405), oversize body (413) or wrong media type (415) needs a caller fix, not a retry loop. Missing subscriptions (404) are not created by reading; a naming conflict (409) or lost create race (412) must not overwrite state. Store failures (500) are not bad input; a lost response does not prove the write failed. Error prose is diagnostic, not a client interface.

SQLite schema version 5 is current. The daemon upgrades version 4 once to store manager responsibilities on subscriptions. Only an empty, uninitialized database may be initialized; refuse unknown versions before changing journal mode. For an incompatible upgrade stop writers, back up consistent state, convert it once and switch services and consumers together. Do not add a legacy reader. Smoke-test delivery and ack, not just stored rules. Roll back code and matching data together; restart subscribers after restoring an older cursor.

## Windows IPC trust boundary

Use a profile that only its owner or a trusted administrator can modify. Windows named pipes have a shared namespace: an ACL on the real listener controls its clients, but a name is not proof of who is listening. The daemon restricts its state directory and pipe to the current user, binds a fresh credential-derived pipe name and atomically publishes the credential in that directory. Node and Go use that private file as the only trust anchor for TLS on the pipe before sending HTTP. They do not use public roots, a previously cached key or TCP if the file cannot be read. Do not publish or transfer the credential with a database backup; a new process creates a fresh one. Processes running under the **same SID** and administrators able to take ownership are outside this isolation boundary.

## Running it

Run one mgrd per Pi profile on each manager host. The daemon owns the database; the [Beeper](beeper-bridge.md), [GitHub](github-bridge.md), and [mail](mail-bridge.md) bridges are separate processes. Run each bridge on just one host to avoid duplicate collection. Only the contract launcher listens on loopback TCP. Normal clients use a Unix socket on macOS/Linux or a Windows named pipe restricted to the signed-in user. All three use the canonical profile's identity, not the spelling of its path.

Set `PROFILE/mgrd/github-bridge-poll-interval` to a positive Go duration (for example, `5m` or `90s`); the default is 5 minutes, and GitHub’s `X-Poll-Interval` remains the lower bound.

Use `mgrd service enable daemon` or `mgrd service disable daemon` to manage the profile login service directly. Stop bridge services separately before disabling the daemon; disabling a service keeps profile data.

For a health check, use the installed `mgrd get /`. For observation without consuming events, use `mgrd get /subscriptions`: it prints the daemon’s JSON, including each cursor and backlog. Both commands use the selected profile’s local transport and exit nonzero when the daemon cannot answer; no service is installed or started. Do not poll a subscription’s `/events` endpoint as a health check: it is a delivery operation.

The first session loading the personal suite verifies the native executable against the checkout pin and prepares only the daemon. A development checkout without a matching pin can build with the toolchain in [go.mod](go/go.mod). A checksum mismatch is never permission to execute the download. To opt out before starting Pi, exclude the `pi-manager/extensions/mgrd.ts` resource in `pi config`. To uninstall, disable the resource, stop any enabled bridges, then run `mgrd service disable daemon` before removing the suite. `/manager on` remains an explicit request to start the service.

### Publishing and pinning a native build

The [release workflow](../../.github/workflows/mgrd-release.yml) publishes from `main` after a change to the Go sources used by mgrd. For the first release or a compiler security fix, dispatch **Publish package** with `package=mgrd` on `main`; select an exact Go patch version to override `go.mod`. On another branch the same dispatch produces a `mgrd-release` Actions artifact, never a release or a checkout pin. The run suffix in the tag distinguishes rebuilds of identical sources. Each asset has been exercised as a real daemon and contract server on its target, not merely cross-compiled.

After attestation and publication, the workflow updates [the checkout pin](releases.json) directly on `main`. This closes the manual promotion gap without pinning an unpublished binary. A source-changing merge can still lack a matching binary while its release is building. Never substitute `latest`; use an already pinned checkout if a working installation cannot wait for the release.

The pin job needs `contents: write` and branch rules that allow the workflow token to commit to `main`. It does not bypass protection. If publication succeeded but pinning failed, rerun the failed job; the published tag need not be rebuilt. Changing the repository to require pull requests for all main updates also requires changing the promotion policy.

### Updating an installed binary

On macOS/Linux, build and validate a **separate file in the installed binary's directory**, then rename it over the old path. Never build or copy directly over the live executable: Go can fall back to a non-atomic copy if its build cache is on another filesystem. From the new checkout, with the target profile selected:

```sh
set -eu
bin="$PI_CODING_AGENT_DIR/mgrd/bin/mgrd"
label=$("$bin" service-name)
next=$(mktemp "${bin}.next.XXXXXXXX")
trap 'rm -f "$next"' EXIT
go -C packages/mgrd/go build -trimpath -o "$next" .
chmod 700 "$next"
new_label=$("$next" service-name)
test "$new_label" = "$label"
mv -f "$next" "$bin"
```

For a prebuilt binary, stage it the same way and check its SHA-256 against the trusted build before the rename. The daemon drains and the bridges exit successfully when they detect changed bytes. Configure each bridge supervisor to restart on a successful exit as well as on failure (for example, `KeepAlive` on macOS or `Restart=always` with systemd). A bridge built before it supported change detection must be restarted manually once. Confirm `mgrd get /` reports the staged binary's SHA-256 after the supervisor restarts it.

On Windows, stage and validate a complete `.exe` for the same profile (check its `service-name` and trusted build hash). Pause consumers and publishers; stop any bridge tasks and their running executables. For a separately installed bridge task, use the same relaunch loop as the daemon: Task Scheduler’s restart-on-failure alone does not relaunch a successful exit. Disable and stop the profile's scheduled task **and confirm the daemon has exited** before replacing the installed file; stopping only the child leaves the task's restart loop active. Keep the old executable for rollback. Re-enable and start the task, check `mgrd get /` and subscriptions, then resume clients. If replacement or validation fails, restore the old binary while supervision is stopped. Use `mgrd service disable daemon` and `mgrd service enable daemon` for the daemon task.
