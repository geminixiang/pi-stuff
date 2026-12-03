# pi-eventloop

The manager processes background events while it is idle instead of waiting for a human prompt to flush a digest. Activate the loop for the current Pi session with `/manager on`. This is a session setting, not a launch role or a Rex label; see [pi-manager](../pi-manager) for the role boundary.

The local queue survives reloads and process exits. Unacknowledged work becomes eligible again after a delay without blocking ready events. An interrupted batch is replayed, so actions with external effects must be idempotent by event ID. The journal assumes one manager consumer and retains acknowledged records. The model acknowledges handled IDs explicitly. Acknowledgement records delivery, not the correctness of a decision.

Work delivered without acknowledgement is retried with exponential backoff and stops after a fixed number of consecutive failures; the manager then receives one blocked event instead of an endless replay. An aborted turn is an interruption, not a failure, and does not count. A resent ID keeps its first record, also after acknowledgement.

A backlog digest reduces scheduling overhead without discarding the individual entries. Its acknowledgement is scoped to the delivered snapshot so a manager cannot accidentally clear work that arrived during the turn.

The scheduler waits for Pi to settle and leaves the editor alone while a draft exists. It does not preempt an in-flight request. Cards use a widget instead of model context; a headless client does not consume cards. Microtasks use the same durable intake and run as synchronous extension callbacks; tasks that need more time should enqueue normal work so the manager can yield.

This package was tested with Pi 1.7, including its explicit aborted-run signal.
