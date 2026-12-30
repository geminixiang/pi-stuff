# Manager replay

Replay drives the real Pi event loop with synthetic events and virtual time. Each scenario isolates one judgment from the real-world action: the model can make a decision, but the fixture only writes that decision into a local event log. Assertions match explicit records, so a fluent explanation cannot substitute for the required action. A fresh session for every scenario prevents one scenario from leaking into another. The suite supplies the available actions separately from the assertions. The fixture sees the action vocabulary but not the expected outcomes, so another suite can reuse the harness without changing its code.

Use a configured CLIProxyAPI provider. The runner loads only that provider and the replay fixture, which turns manager mode on for the event loop itself; pi-manager is not loaded, because `/manager on` would contact the running mgrd and could install or restart its service. A separate replay subscription backed by an in-memory store exercises delivery without contacting the running mgrd or consuming its events. The virtual clock advances between event groups after the previous group settles; model latency is not simulated. This measures the decisions and end-to-end delivery in these scenarios, not latency or the behavior of external systems.

`node evals/manager-replay/run.ts --model cliproxyapi/gpt-6.2-sol:low --model cliproxyapi/gpt-6-luna:low --runs 3`

## Consumer crash and handoff

Run `node --test evals/manager-replay/recovery.test.ts` on macOS or Linux with Go installed. No provider, Pi session, or running mgrd service is needed. The test runs the Go daemon in contract mode on a private loopback port, kills a separate process running the production subscription client at a known boundary, then restarts the daemon on the same temporary database and pulls with a replacement over HTTP.

| Crash point                                             | What the replacement sees                                                                            |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| After handoff, before ack                               | The completion is redelivered by mgrd.                                                               |
| After ack, before review                                | The completion is no longer delivered to that subscription.                                          |
| After ack, with the report saved to the task before ack | No redelivery, but the replacement can read the pending completion from the same SQLite task record. |

The fixture uses the existing task store without importing the Pi SDK. It writes the unreviewed report against the current attempt without changing the task's status or result. The replacement can recover it and move the task to `review`.

A separate retry test simulates an effect succeeding before the task records it. The fake downstream uses create-if-absent with the event identity as its key; a replacement verifies the existing effect rather than overwriting it, then moves the task to `review`. Real destinations need their own idempotency or read-back mechanism.

## Pi to Claude Code handoff

Run `node --test evals/manager-replay/attempts.test.ts` for the SQLite contract. A running task has a stable `task_id`. A dispatch creates a fresh `attempt_id` against the current attempt (or `null` when none is active). A status, assignee, or result change clears the active attempt in the same statement. Record the current attempt's report before acknowledging delivery: only the first write succeeds. A replacement reads the current attempt from SQLite, even if no report arrived yet. Acceptance moves the task to `review`, not `done`, and copies the stored report and clears the attempt atomically.

With `pi` and `claude` on `PATH`, run `node evals/manager-replay/harness-handoff.ts`. Both CLIs run in a temporary directory against a scripted Anthropic Messages endpoint on loopback. The fixture drives Pi's `write` tool to create a randomly marked draft, then Claude Code's `Read` tool to recover the marker from that file. It checks that the briefs carry the same task ID and different attempt IDs. A new manager process accepts the report based on Claude's read. The driver then delivers Pi's intentionally delayed report and verifies it cannot change the result. No credentials, hosted inference, or user services are used.

The smoke wires the store directly. It does not enable this flow in `/manager`, test hosted model behavior, execute external effects, or cover cross-machine handoff or power loss.
