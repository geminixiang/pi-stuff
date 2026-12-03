# pi-manager

Use `/manager on` to activate manager mode in the current Pi session, `/manager off` to release its resources, and `/manager` to check its status. The setting follows the session on reload or resume, not the terminal. New sessions start off. Pi only creates a resumable session file after the first conversation message.

Workers are ordinary agents. A worker runs the harness's normal interactive TUI with the flags a person would use, with no role flag, hook, wrapper or extra prompt. The manager observes from outside, as a parent process observes a child with `wait` and a browser watches its renderers without changing them. State comes from the program status the harness reports to the terminal, and from whether the process is still running. Reply text comes from the harness's own session files, located through the resume record the harness reports. Where a harness keeps no readable transcript, the manager uses terminal scrollback and labels it as such; scrollback is not a verified reply.

Load pi-eventloop with pi-manager so worker completions are delivered by the manager event loop. Rex labels record ownership. Multiple managers can share the worker session without sharing ownership.

A run that ends in an error while the process is still alive gets "continue" after an exponential backoff, and is not reported as done. The harness's own retry covers seconds; this policy covers longer outages. After a fixed number of failures in a row, the manager stops continuing and is notified once that the worker is blocked. A new process starts with a fresh count. A reply is read only from the session that belongs to the process that reported the status, so a late event from an older process cannot replace a newer result.

Rex cannot replay events missed during disconnects; reconnecting reconciles current state only. Workers run on the same host and use the binaries on its PATH.
