# mail-bridge

Publishes new INBOX mail through [mgrd](README.md). It needs a server that permits password-based IMAP over verified TLS and an app password. Gmail and iCloud availability depends on account policy; Outlook.com and Exchange Online require OAuth, which this bridge does not implement. Do not weaken account security to enable it.

## Set up a mailbox

With the target Pi profile selected, run `mgrd mail-bridge add` for guided setup, or pass the label, address and IMAP host explicitly. Add explicitly recognized recipient aliases as trailing arguments if needed. Enter the app password at the hidden local prompt, not in the command or in chat. Run the same command to rotate the password. The macOS login Keychain, Linux Secret Service or Windows Credential Manager must be available to the same login user who runs the bridge; there is no plaintext fallback.

Run one `mgrd mail-bridge` per profile, not one service per mailbox. On macOS use the [GitHub bridge launch-agent template](github-bridge.md#run-as-a-launch-agent-macos), replacing `github-bridge` in the label and arguments with `mail-bridge`. Start it under the logged-in user; on other platforms run it in that user's session with their credential store available. Restart the process after adding or removing accounts. For each account, collect on only one host. Verify with a new test message after the first `connected` event; older mail is intentionally not forwarded.

Use `mgrd mail-bridge list` to see configured accounts and their last reported status; it is not a live probe.

Subscribe by `source=mail` and `account=work`; urgency is a subscriber decision. Check catch-all rules before adding another mailbox: filters are not access control. Senders, subjects and short previews are untrusted and can contain private content. Protect the profile and its event store accordingly.

## Limits and removal

IMAP IDLE wakes the bridge; UID checkpoints recover mail still in INBOX after a disconnect. Moves or deletions before collection can be missed. A UIDVALIDITY change announces the gap and creates a new baseline. The bridge does not mark mail read, collect attachments, expose search, or retrieve Gmail labels and threads. A short plain-text message can fit in the preview.

When IDLE is unavailable, a positive Go duration in `PROFILE/mgrd/mail-bridge-poll-interval` overrides the 10-minute default, using the [same convention as GitHub](github-bridge.md#change-the-polling-interval).

Stop the bridge before running `mgrd mail-bridge remove work`, then restart it for any remaining accounts. Revoke the dedicated app password at the provider, too. Removing an account clears its local checkpoint, not events already stored in mgrd; adding it again starts a new baseline without collecting mail received while it was disabled.
