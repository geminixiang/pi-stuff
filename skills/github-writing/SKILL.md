---
name: github-writing
description: Write Git commit messages, issues, and pull requests, including titles, evidence, UI screenshots and reviewer-facing descriptions. Also use when picking and fixing issues in someone else's repository.
license: Apache-2.0
metadata:
  author: pi-stuff contributors
  based_on: Armin Ronacher (mitsuhiko/agent-stuff commit) and Sentry (getsentry/skills pr-writer); see the SOURCE.txt files
  source: https://github.com/geminixiang/pi-stuff/tree/main/skills/github-writing
---

# Commit messages and titles

Use this skill for the subject or title, [issue](issue.md) for the problem and evidence, and [pr](pr/guide.md) for the argument for a change. Use [UI evidence](pr/ui-evidence/guide.md) for screenshots. To contribute to someone else's repository, follow [upstream](upstream.md). Repository rules, including CONTRIBUTING, templates, and local skills, take precedence.

## Title

`<type>(<scope>): <summary>`

Commit subjects and PR titles follow one standard, because a squash merge can turn the PR title into the commit subject on the default branch. A reader of `git log` should understand the change without opening the PR. Issue titles use the same format.

- Pick a type that captures the main change: `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, or `perf`.
- Use a short noun for the scope. If there is no useful scope, write `<type>: <summary>`.
- Write an English imperative summary, with no trailing period. Keep the whole line to 72 characters or fewer. Describe the outcome, not the work session: `fix(parser): Reject incomplete records`.
- Title a PR for its full diff against the base, not its latest commit. For a single-commit PR, use the commit subject unchanged.
- Leave out the PR number; GitHub appends it on squash merge.
- Exception: an issue that tracks a group of other issues uses `Epic: <summary>` as its title. Commit subjects and PR titles never use it.

## When committing

Review status and the diff before staging. Honor any file paths, globs, and writing instructions in the request. If extra changes are ambiguous, ask what to include. Stage only intended changes and review the staged diff before committing.

Add a body after a blank line only when the reason or tradeoff needs more explanation. State the problem and why this change solves it, as the opening of a PR body does. Do not add breaking-change markers, footers, or sign-offs by default. Creating a commit does not authorize a push.
