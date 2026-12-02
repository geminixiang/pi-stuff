# pi-manager

Start Pi with `--role manager` for the manager; launchers give worker sessions their own role instead of inferring it from Rex labels or inheriting it from a parent process.

Load pi-eventloop with pi-manager so worker completions are delivered by the manager event loop. Rex provides the pane ID used to associate a worker with its journal; labels record ownership, not the Pi role. Multiple managers can share the worker session without sharing ownership.

Rex cannot replay events missed during disconnects; reconnecting reconciles current state only. Terminal fallback is scrollback, not a verified reply. Workers run on the same host and use the binaries on its PATH.
