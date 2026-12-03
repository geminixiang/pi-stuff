# pi-tasks

Tasks stay grouped by project but live in the Pi agent directory, so using the extension does not modify the project. The task board discovers projects from local Pi sessions and serves a read-only overview on the same machine.

No session receives task reminders in its prompt. A manager decides what to raise from its event queue, so a second, unqueued source of follow-ups is not injected; read the list with `task_list` when needed.
