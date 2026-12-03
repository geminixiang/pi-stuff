# pi-manager

Use `/manager on` to activate manager mode in the current Pi session, `/manager off` to release its resources, and `/manager` to check its status. The setting follows the session on reload or resume, not the terminal. New sessions start off. Pi only creates a resumable session file after the first conversation message. There is no launch role; manager mode is never inferred from Rex labels.

Load pi-eventloop with pi-manager so worker completions are delivered by the manager event loop. Rex labels record ownership. Multiple managers can share the worker session without sharing ownership.

A Pi worker is an ordinary Pi session started with the flags a person would use. The manager observes it from outside, as a parent process observes a child with `wait`: state comes from the status Pi reports to the terminal and from whether the process is alive, and the reply comes from Pi's own session file, found through the resume record Pi reports. A run that ends with a provider error, or a process that exits without a reply, becomes an error event. The manager decides what to do; nothing is resumed automatically. A reply is read only from the session of the process that reported the status, so a late event from an older process cannot replace a newer result.

Claude Code, Codex and agy workers still run through a launcher that adds a Stop hook or a stream-json bridge and records replies in a per-pane journal. That stays until reading their native session files has been shown to map each file to the right pane, including several workers in one directory, and to be complete when the harness reports done.

Rex cannot replay events missed during disconnects; reconnecting reconciles current state only. Terminal fallback is scrollback, not a verified reply. Workers run on the same host and use the binaries on its PATH.
