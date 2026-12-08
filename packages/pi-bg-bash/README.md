# pi-bg-bash

Background jobs keep their registry and logs in Pi's agent directory so reload can recover work without modifying the project. The launcher gives its shell wrapper private arguments for exit tracking rather than exporting them to the job. Jobs do not inherit the session's `REX_*` variables, because a job is not a Rex block and should not act on the pane that started it; pass them in `env` when a job really needs them. Notifications redact recognized credentials; raw logs on disk do not.

Awaited jobs can wake the Pi session that started them. In a session with manager mode on (`/manager on <name>` from pi-manager), job completions and log matches are instead posted to [mgrd](../mgrd) with source `bg-bash` and that name as `owner`, so the manager's subscription rules decide whether they wake it. Only when the event certainly did not get in, because the connection was refused or mgrd rejected it, is the session notified as it would be without a manager. When the outcome is unknown, for example the response was lost, the same event ID is retried every 10 seconds and by the next session, and mgrd's deduplication keeps one copy; notifying the session too would deliver it twice. Until one of the two paths takes the event, it is kept with the job record, so a session that ends in between does not lose it. Used on its own, pi-bg-bash only notifies its session. GitHub notifications reach the manager through [github-bridge](../github-bridge) instead.

State moves forward only when the agent has no copy yet; existing agent state takes precedence. Imported jobs keep their log references because a running process can still be writing to them.

Jobs run through `bash`, so on Windows pi-bg-bash needs Pi running inside WSL or a `bash` from Git Bash on `PATH`; it has not been tested on Windows.

The risky-command gate covers background launches, not Pi's separate foreground shell tool. Use a reviewed workspace; shell programs can observe their normal process environment and perform external effects.
