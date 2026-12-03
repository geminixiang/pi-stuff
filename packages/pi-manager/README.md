# pi-manager

Use `/manager on` to activate manager mode in the current Pi session, `/manager off` to release its resources, and `/manager` to check its status. The setting follows the session on reload or resume, not the terminal. New sessions start off. Pi only creates a resumable session file after the first conversation message. Launchers give workers `--role worker`; neither role is inferred from Rex labels.

Load pi-eventloop with pi-manager so worker completions are delivered by the manager event loop. Rex provides the pane ID used to associate a worker with its journal; labels record ownership, not the Pi role. Multiple managers can share the worker session without sharing ownership.

Rex cannot replay events missed during disconnects; reconnecting reconciles current state only. Terminal fallback is scrollback, not a verified reply. Workers run on the same host and use the binaries on its PATH.

A Pi worker whose run ends with a provider error resumes itself with exponential backoff instead of looking finished. Pi's own retry covers seconds; this restart policy covers longer outages. After a fixed number of consecutive failures the worker stops and the manager is notified once as blocked. An interrupted run is a human decision and resets the count. Worker replies carry the incarnation of the process that wrote them, so a late reply from an older incarnation cannot replace a newer result.
