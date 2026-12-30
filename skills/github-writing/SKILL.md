---
name: github-writing
description: Write Git commit messages, issues, and pull requests, including titles, evidence and reviewer-facing descriptions.
---

# Commit messages and titles

Use this skill for the subject or title, [issue](issue.md) for the problem and evidence, and [pr](pr/guide.md) for the argument for a change. Repository rules, including CONTRIBUTING, templates, and local skills, take precedence.

## Format

`<type>(<scope>): <summary>`

- Pick a type that captures the main change: `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, or `perf`.
- Use a short noun for the scope. If there is no useful scope, write `<type>: <summary>`.
- Write an English imperative summary, with no trailing period. Keep the whole line to 72 characters or fewer. Describe the outcome, not the work session: `fix(parser): Reject incomplete records`.
- Exception: an issue that tracks a group of other issues uses `Epic: <summary>` as its title. Commit subjects and PR titles never use it.

## When committing

Review status and the diff before staging. Honor any file paths, globs, and writing instructions in the request. If extra changes are ambiguous, ask what to include. Stage only intended changes and review the staged diff before committing.

Add a body after a blank line only when the reason or tradeoff needs more explanation. Do not add breaking-change markers, footers, or sign-offs by default. Creating a commit does not authorize a push.
