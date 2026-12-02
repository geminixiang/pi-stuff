# pi-eventloop

The manager processes background events while it is idle instead of waiting for a human prompt to flush a digest. The Rex role signal is the same one used by the GitHub inbox. Producers keep their existing delivery path if no manager loop accepts an event.

The local queue survives reloads and process exits. Unacknowledged work becomes eligible again after a delay without blocking ready events. An interrupted batch is replayed, so actions with external effects must be idempotent by event ID. The journal assumes one manager consumer and retains acknowledged records. The model acknowledges handled IDs explicitly. Acknowledgement records delivery, not the correctness of a decision.

The scheduler waits for Pi to settle and leaves the editor alone while a draft exists. It does not preempt an in-flight request. Cards use a widget instead of model context; a headless client does not consume cards. Microtasks use the same durable intake and run as synchronous extension callbacks; tasks that need more time should enqueue normal work so the manager can yield.

This package was tested with Pi 1.7, including its explicit aborted-run signal. Set `PI_EVENTLOOP_DISABLED=1` before starting the manager to fall back to the original notification path.
