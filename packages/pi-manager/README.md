# pi-manager

Start Pi in a Rex session labeled `manager`, or run `/reload` there after updating. Rename custom manager sessions to `manager` instead of using `PI_MANAGER_SESSION_LABEL`; keeping one Rex role boundary prevents workers from starting manager automation.

Multiple managers can share the session: Rex block labels preserve per-pane ownership across Pi reloads without a shared registry. Labels isolate the tools, not Rex server access; a replacement pane does not inherit workers.

Set `PI_MANAGER_SESSION` if workers live outside the default `worker` session. Override a launch command as a JSON argument array, for example `export PI_MANAGER_PI_CMD='["pi","--model","provider/model:medium"]'`. Worker launches bypass supported approval and trust prompts per launch, not globally. Use only reviewed workspaces.

Workers run on the same host as the manager and need Node 22.19+. Tested with Pi 1.7 and Rex 0.1.0-preview.25.

## Migrate from the shell tools

After upgrading, stop the legacy watcher and auto-approver. Match `~/.pi/manager-tabs.tsv` to actual Rex blocks, then use `worker_adopt` for each verified worker in its manager's pane. Never import the shared registry wholesale. Check ownership with `worker_list` before retiring the old symlinks and registry. Adopted workers keep running; launch overrides and exact reply hooks apply only to new workers.

Routine worker completions share `/queue` with shell jobs when `pi-bg-bash` is loaded. Keep the default unless you need completions to wake the manager (`PI_MANAGER_DONE_LEVEL=urgent`).

Rex cannot replay events missed during a disconnect; reconnecting reconciles current state only. Treat marked fallback as scrollback, not a verified agent reply. Notices carry a task ID when known, but the manager decides whether to update the task.
