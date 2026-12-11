# github-bridge

Translates [GitHub notifications](https://docs.github.com/en/rest/activity/notifications) into CloudEvents and posts them to the [mgrd](README.md) ingress. It is a bridge: it does not filter, classify or decide. It carries the facts a subscriber classifies on (`subject` is `owner/repo`, so a manager can subscribe to its repositories with a prefix; `reason`, `bot` and `mentionsme` are extension attributes) and a reference in `data`, so the manager reads details back with `gh`.

## Why it looks like this

- GitHub has no push channel for a user's notifications without registering an app, so the bridge polls through the logged-in `gh` CLI. Every request is a `gh api` call that obtains its own credential; the bridge never reads or holds a token, so a re-login needs no restart. The login used for `mentionsme` is read once per process, so switching GitHub accounts needs a restart. It honors `X-Poll-Interval` and sends `If-Modified-Since`, so an unchanged inbox costs one request that does not count against the rate limit.
- Only participating notifications are read, as the manager's previous in-session inbox did.
- The first run records the server time as a checkpoint and sends nothing: unread history is not a reliable inventory of open work. Later runs read everything updated since the checkpoint and, once every event is accepted, move it to the newest `updated_at` they forwarded, written atomically. A missing or invalid checkpoint, at startup or while running, starts a new baseline only after mgrd has accepted a `connected` event that says why, so skipped history is never silent. An outage is caught up after restart. Notifications read or dismissed on GitHub during an outage drop out of the unread list and are not caught up.
- Deduplication is the ingress's: `source` is `github` and `id` is `<notification>:<updated_at>`, so the overlap between polls and a restart collapses, and a thread that changes again is a new event.
- `reason` is why the user is subscribed to the whole thread. `bot` and `mentionsme` describe only what `latest_comment_url` points to, which is not necessarily what triggered the notification. They are independent facts: `bot` is what GitHub reports about the author (an App, or a login ending in `[bot]`), and `mentionsme` is a direct `@login` outside block quotes, fenced and indented code blocks and code spans, by someone other than the user, whoever wrote it. When that content is gone (404 or 410), both are left out rather than guessed.
- A poll either forwards its whole batch or fails before the checkpoint moves: authentication errors, rate limits, other non-2xx answers, truncated or malformed responses (including a 200 for the latest comment that is not a comment, issue or pull request) and a page that links to itself all end the process, because mgrd keeps the first copy of an event and a later corrected copy would be ignored. Waiting out a rate limit is left to the service manager's restart delay.
- On any failure, including mgrd being unreachable, the bridge posts one `failed` event if it can and exits; restarting is the service manager's job. As in [beeper-bridge](beeper-bridge.md), the failed event ID is the time of the last `connected` event, so a restart loop during one outage produces one event. The checkpoint and the last connection live in `PROFILE/mgrd/`.
- An event that mgrd rejects as invalid (400) is logged and skipped.

## Change the polling interval

Put a positive [Go duration](https://pkg.go.dev/time#ParseDuration), such as `10m`, in `PROFILE/mgrd/github-bridge-poll-interval`. Remove the file to restore the five-minute default. GitHub's `X-Poll-Interval` remains the minimum. Invalid values fall back to the default and are reported in a `connected` event note once until the file becomes valid or is removed.

The bridge reads the file after each successful poll before choosing the next delay. Changes do not interrupt a sleep already in progress and require no restart. The setting lives with the profile, not in the service definition or the daemon-owned database.

## Run as a launch agent (macOS)

Run this bridge on one host only, even when several hosts run a manager and their own [mgrd](README.md); otherwise every host collects the same notifications. pi-manager does not install bridges. Use the executable and profile selected for mgrd.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>SERVICE_NAME.github-bridge</string>
  <key>ProgramArguments</key>
  <array><string>MGRD</string><string>github-bridge</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PI_CODING_AGENT_DIR</key><string>PROFILE</string><key>PATH</key><string>GH_DIR:/usr/bin:/bin</string></dict>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardErrorPath</key><string>LOG_FILE</string>
</dict>
</plist>
```

Replace `SERVICE_NAME` with the output of `mgrd service-name`. Replace `MGRD`, `PROFILE`, `LOG_FILE` and `GH_DIR` (the directory containing `gh`, from `dirname "$(command -v gh)"`) with absolute paths, save it under `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`. launchd starts agents with a minimal `PATH`, so `gh` from Homebrew is not found without it. `ThrottleInterval` keeps a failing bridge from calling GitHub more than once a minute.
