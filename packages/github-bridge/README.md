# github-bridge

Translates [GitHub notifications](https://docs.github.com/en/rest/activity/notifications) into CloudEvents and posts them to the [mgrd](../mgrd) ingress. It is a bridge: it does not filter, classify or decide. It carries the facts a subscriber classifies on (`subject` is `owner/repo`, so a manager can subscribe to its repositories with a prefix; `reason`, `bot` and `mentionsme` are extension attributes) and a reference in `data`, so the manager reads details back with `gh`.

## Why it looks like this

- GitHub has no push channel for a user's notifications without registering an app, so the bridge polls through the logged-in `gh` CLI. Each request runs `gh`, which reads the current credential, so a re-login needs no restart. It honors `X-Poll-Interval` and sends `If-Modified-Since`, so an unchanged inbox costs one request that does not count against the rate limit.
- Only participating notifications are read, as the manager's previous in-session inbox did.
- The first run records a checkpoint and sends nothing: unread history is not a reliable inventory of open work. Later runs read everything updated since the checkpoint, so an outage is caught up after restart. Notifications read or dismissed on GitHub during an outage drop out of the unread list and are not caught up.
- Deduplication is the ingress's: `source` is `github` and `id` is `<notification>:<updated_at>`, so the overlap between polls and a restart collapses, and a thread that changes again is a new event.
- `bot` and `mentionsme` describe the latest comment. A comment counts as automated when its author is a GitHub App or bot account, or its text carries a common agent footer; `mentionsme` is a direct `@login` outside quotes and code, from someone other than the user and not automated. When the comment cannot be read (deleted or no access), both are left out rather than guessed.
- On any failure, including mgrd being unreachable, the bridge posts one `failed` event if it can and exits; restarting is the service manager's job. As in [beeper-bridge](../beeper-bridge), the failed event ID is the time of the last `connected` event, so a restart loop during one outage produces one event. The checkpoint and the last connection live in `~/.local/share/manager/`.
- An event that mgrd rejects as invalid (400) is logged and skipped.

## Run as a launch agent (macOS)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>github-bridge</string>
  <key>ProgramArguments</key>
  <array><string>NODE</string><string>CHECKOUT/packages/github-bridge/src/main.ts</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>GH_DIR:/usr/bin:/bin</string></dict>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>LOG_FILE</string>
</dict>
</plist>
```

Replace `NODE`, `CHECKOUT`, `LOG_FILE` and `GH_DIR` (the directory containing `gh`, from `dirname "$(command -v gh)"`) with absolute paths, save it under `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`. launchd starts agents with a minimal `PATH`, so `gh` from Homebrew is not found without it.
