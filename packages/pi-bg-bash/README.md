# pi-bg-bash

Background jobs keep their registry and logs in Pi's agent directory so reload can recover work without modifying the project. The launcher gives its shell wrapper private arguments for exit tracking rather than exporting them to the job. Jobs do not inherit the session's `REX_*` variables, because a job is not a Rex block and should not act on the pane that started it; pass them in `env` when a job really needs them. Notifications redact recognized credentials; raw logs on disk do not.

Awaited jobs can wake the Pi session that started them. With pi-eventloop active, manager job completions, log matches and GitHub notices use the same durable delivery, so nothing in a manager session reaches the model by another path. Without it, the extension notifies its own session as before. Whether the event loop is present is decided by whether it accepts the event, not by configuration. Other sessions do not collect GitHub notifications. The collector uses the authenticated `gh` account and respects GitHub's polling interval. Its polling errors and a stopped collector are queued with event IDs like any other notice, so the manager sees them instead of a digest that waits for the next prompt.

State moves forward only when the agent has no copy yet; existing agent state takes precedence. Imported jobs keep their log references because a running process can still be writing to them. GitHub starts from current work if it has no checkpoint, because unread history is not a reliable inventory of open work.

The risky-command gate covers background launches, not Pi's separate foreground shell tool. Use a reviewed workspace; shell programs can observe their normal process environment and perform external effects.
