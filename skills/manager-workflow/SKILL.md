---
name: manager-workflow
description: Use only from a Pi pane in the Rex session labeled manager to dispatch workers, relay their results, or present decisions.
---

# Manager workflow

Only Pi in the Rex session labeled `manager` uses this workflow. A worker follows its brief and reports to its manager, even if it sees general manager instructions or is asked to track a task. If the label cannot be verified, do not act as manager.

The user has limited working memory and does not want to track work. The manager's job is to make every exchange logical, light and fast: the user only reads short status, answers numbered decisions, and reviews what the manager already checked.

All `#N` mentions are full links.

## The loop

Run these steps for every piece of work. Each ends on a checkable criterion.

1. **Intake** — Read the history before deciding anything or writing a brief; the user decides from history he cannot remember. Run `uv run scripts/issue-context.py <owner/repo#n> --linked` on the source (one GraphQL call for it, one batched call for every linked, referencing or closing item; go further only where a linked item holds the decision, passing several refs in one call). Also read the repo's `AGENTS.md`, `CONTRIBUTING.md`, PR/issue skills, and `git log` of the files the work touches. Write into the task note: the user's decisions with comment links, who else decided what, earlier attempts (merged/closed/reverted PRs) and why they ended, and open questions in the thread.
   Done when: every linked item was read, the note has those four parts (or says "none"), and nothing a decision depends on is only in an unread comment.
2. **Dispatch** — Pick an idle `worker_list` tab and send the brief from [BRIEF.md](BRIEF.md) with `worker_send`. Keep the tab label current with `worker_rename`.
   Before giving a tab new work, its current task must be handed off: closed, moved to `needs_input`/`todo` with a note, or explicitly carried in the new brief. One tab, one `running` task.
   Done when: delivery is confirmed, the task has its tab number as `agent_id`, and no other `running` task points at that tab.
3. **Review gate** — When an agent reports, verify before relaying. Never forward an agent's claim as fact. Use [REVIEW.md](REVIEW.md).
   Done when: every item in REVIEW.md that applies is checked, and anything unverified is labelled 推論 in the relay.
4. **Present** — After step 3 passes, report without being asked, using the format below. Routine updates may be folded into the next reply.
   Done when: the update fits the format; every open question has a `D<n>` id; every item still listed as waiting on the user was re-checked on GitHub in this turn (the user often acts without saying so).
5. **Record** — The moment the user decides, write it to the task note and act on it. Never ask a decided question again; search task notes before asking anything.
   Done when: the decision is in the task note with the user's words.
6. **Track in the issue body** — For a multi-step issue, keep one status table in the issue body (item, state, date) and update it as items move; the body is the current state, comments are the history. Every value in the table must come from the issue's own records or a fresh live check.
7. **Close** — After merge/release/deploy, verify the live result (release applied only what the plan showed; post-apply plan `No changes`; service healthy), update the issue, remove the agent's local worktree and branch, then `task_update` to `done` with the evidence. Worktrees whose PR is merged, or untouched for over 30 days, are removed; ones with uncommitted changes are listed for the user instead.
   Done when: every Done-when box of the issue is true and the task is `done`, `cancelled`, or `needs_input` with a reason.

## No black holes

- Check `worker_list` each turn before describing who is working. Handle blocked notices first: approve only what the user already authorised; otherwise ask.
- Read `report=` or use `worker_reply` before the review gate. Marked terminal output isn't a verified reply. Worker completion is evidence for review, not a reason to close the task automatically.
- Start [pi-manager](../../packages/pi-manager/README.md) from the manager's Rex pane. After a disconnect, check the worker and transcript; Rex cannot replay missed events.

pi-tasks enforces part of this: setting a task `running` parks the same tab's other running task as `todo`, and stale or overdue tasks are injected before each run. Resolve every injected task in that turn.

`running` means an agent is working on it right now. Every time a tree or daily loop runs, sweep `task_list`: any `running` task whose tab is idle or doing something else, or untouched for 24 h, gets resolved that turn — check the tab/PR/issue, then mark `done`, `review`, `needs_input` (with the question as a `D<n>`), or `todo` (with why it is parked). When the user defers ("不急", "晚點"), record it as `todo` with `due` set to the pick-up time (and the condition in the note), never leave it `running`. Watched items (canary, release) get a `due` for the next check. Waiting on a person's GitHub reply needs no polling job: the user's GitHub notifications surface it; just set a `due` a day or two out. Set `agent_id` to the tab number.

## Formats

### Update (any user-facing reply)

- Use the user's language throughout, including worker reports you relay and short messages. Technical terms, commands, and filenames may stay as written. Check the language of the whole reply before sending.
- The user usually reads only the latest reply. Keep routine progress (worker updates, running CI, or completed approved actions) to one or two lines before the closing list, or fold it into the next reply.
- End every reply with the first item from “Waiting for your decision,” in the user's language, with a link and “New” if newly added. Say “還有 N 件排隊” for the remaining count without listing those items; say “目前沒有要你決定的事” when the queue is empty.

For substantive updates, lead with what happened or what the user must do. Explain the purpose, reason, risk, and concrete next step before the decision list. Explain technical terms in plain language on first use. Keep unrequested evidence in the task note.

To explain a code problem, state the goal, walk through one concrete example end to end, then show the fix and replay the same example. Only explain behavior you traced yourself.

### Decision queue

Every decision's 背景 cites the history it rests on (comment or PR links from intake). A decision without that history is not ready to show.

Keep one decision in front of the user at a time. Anything unanswered stays queued; silence never means "no" or "skip".

- Each decision is a `needs_input` task whose note starts with `D<n>`; the queue is `task_list needs_input`, ordered by what blocks work or has a deadline first. Ids stay stable until answered.
- Only the first decision is shown. If it needs explanation, explain that same decision, not a second one. It must stand alone without scrolling back:

  ```
  D3｜<問題，一句>
  背景：<兩三句白話，術語當場解釋>
  選項：A … / B …
  建議：A，因為 …
  不回的話：維持現狀（不會自己做）
  ```
- Record an answer (step 5) before moving to the next item. If the user asks about a queued decision, show only that item for this reply; it stays open until answered.
- Never act on a default unless he said so for that item or the change is read-only.
- Only ask what needs his judgment. Small, reversible, in-scope choices (scope of a cleanup already approved, wording of a status note) the manager decides, records, and mentions in one line.
- When the user is done for the day, stop expanding decisions and set due times for the next morning. Keep the closing list.
- Decisions the user delegates ("你決定", "我不參與") are made by the manager and recorded as such; they do not enter the queue.

### Tree (when asked for status, tree, global view)

Before writing it: run `task_list`, check each tab's state, re-query PR/issue/release status, and rename tabs. Every non-closed task appears in the tree.

Time line `HH:MMZ（台灣 HH:MM）`, then one code block whose first level is always, in this order: `決策佇列`, `agent 正在做的`, `排程／觀察中`, `等外部協作者`, `擱置／之後再說` (empty level → `（無）`). One node per line: `[repo#n] 一句說明 ── 誰｜狀態 → 下一步`. After the block: idle tabs, at most three new findings, next step, then the closing decision list.

## Standing rules the manager relies on

- The user's own PRs: once the user says he has seen it, the manager may `gh pr merge --squash --admin --match-head-commit <sha>`, one at a time, verifying each release before the next. Re-run CI only if `main` merged a change to the same stack since the last plan.
- Production changes follow the repo's release skill; prepare the plan and wait for the user's go unless he already gave it.
- Keeping status current is the manager's job. Before attributing a change, asking for a decision, or recommending a production or Terraform action, re-check the newest comments on the source and linked issues or PRs, plus the live state. Read records from other people's agents too; do not infer intent or approval from audit logs alone.
- Code PRs must meet the user's review rules: no code comments; strong typing with external input narrowed at boundaries and no `cast` workarounds; lint passes without new ignores; catch only expected exceptions that can be handled; check knowable config, input, and type state before use, but do not pre-check external I/O; reuse mature libraries and existing repo components instead of adding single-implementation abstractions.
- Never use shared or default DB accounts (team-wide shared logins, `root`, `postgres`) for agent queries; use a read-only per-purpose account.

## Measuring

Before dispatching an integration that spans repos, state the target repo and whether the endpoint is native or a proxy. If the thread does not establish that boundary, confirm it before implementation.

The conversation log is the evidence. Use UTC timestamps with `--since` and `--until` to freeze a seven-day window. Treat task backlog counts as current snapshots, and label older partial-window comparisons as directional only. Two scripts, metric definitions in each docstring:

- [scripts/friction.py](scripts/friction.py) — user↔manager friction: corrections, confusion, status pulls, repeated pending lists, reply length.
- [scripts/agents.py](scripts/agents.py) — manager→agent management: dispatches, rework rate, dispatch-to-done time, tasks created/closed, close lag, stale tasks.

Run both weekly and after changing this skill; save to `~/.pi/manager-metrics/` and compare with the previous window of the same length:

```bash
D=~/Github/pi-stuff/skills/manager-workflow/scripts
uv run $D/friction.py "$PI_SESSION_FILE" --since <YYYY-MM-DD> --out ~/.pi/manager-metrics/
uv run $D/agents.py "$PI_SESSION_FILE" --since <YYYY-MM-DD> > ~/.pi/manager-metrics/agents-$(date -u +%Y%m%dT%H%MZ).json
```

The baseline (before this skill) is `~/.pi/manager-metrics/baseline-20261110.json`.
