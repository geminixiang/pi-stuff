# pi-eventloop

The manager processes background events while it is idle instead of waiting for a human prompt to flush a digest. Activate the loop for the current Pi session with `/manager on <name>`. This is a session setting, not a launch role or a Rex label; see [pi-manager](../pi-manager) for the role boundary.

The local queue survives reloads and process exits. Unacknowledged work becomes eligible again after a delay without blocking ready events. An interrupted batch is replayed, so actions with external effects must be idempotent by event ID. The journal assumes one manager consumer and retains acknowledged records. The model acknowledges handled IDs explicitly. Acknowledgement records delivery, not the correctness of a decision.

Work delivered without acknowledgement, including work whose turn was aborted, is retried with exponential backoff and stops after a fixed number of consecutive failures; the manager then receives one blocked event instead of an endless replay. Counting aborts keeps a turn that keeps aborting on the same event, for example a provider rejecting its content, from replaying it every second. A resent ID keeps its first record, also after acknowledgement.

A backlog digest reduces scheduling overhead without discarding the individual entries. Its acknowledgement is scoped to the delivered snapshot so a manager cannot accidentally clear work that arrived during the turn.

The scheduler waits for Pi to settle and leaves the editor alone while a draft exists. It does not preempt an in-flight request.

With `/manager on <name>` the loop reads that subscription from [mgrd](../mgrd). During the transition, the local event queue belongs only to the default `manager` subscription. Its purpose is to stop interrupting the user: only urgent events start a turn (or steer into a running one). General and low events are added to the session without starting a turn, so the next natural turn, a user prompt or an urgent event, carries them; the status line counts them until then. An urgent event that arrives while Pi is busy without a run, for example compacting, waits until Pi is idle, because only a run or an idle session can take a new turn. Events are acknowledged once they are handed to Pi, together with the turn they opened, which mgrd counts. An interrupted or failed turn does not resend them, because they are already in the session; if the acknowledgement itself fails, it is retried without handing the same events over again. A rejected acknowledgement (400) is an operator error, not a transient failure: the loop stops, the status line shows the reason, and `/manager on <name>` or a new session resumes it. When mgrd is unreachable the status line says so and the loop retries every 10 seconds, launchd's default `ThrottleInterval` before it restarts a crashed job.

This package was tested with Pi 1.7, including its explicit aborted-run signal.
