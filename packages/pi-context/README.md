# @geminixiang/pi-context

See what fills the Pi context window and how it changed request by request. A terminal port of the ideas in [dsh-context](https://github.com/bowenliang123/dsh-context).

## Install

```sh
pi install ./packages/pi-context
```

## Use

`/context` opens a view with four tabs. `/context items`, `/context events` and `/context tools` open a specific tab.

- **Header**: estimated and provider-reported tokens, window share, where auto-compaction triggers and how much room is left, request/turn/compaction counts, and session cost.
- **Trend**: provider prompt usage is the source for completed requests, so changes in the actual prompt remain visible even if a send-time hook alters what the session recorded. Category breakdowns are estimates from the session, not provider measurements. Use Delta to compare changes between requests and scroll the selected request’s details in a short terminal.
- **Items**: every message still in context, newest first, with its position, category, the request that introduced it, and its size. `c` filters by category.
- **Events**: compactions with the tokens they freed, branch summaries, model switches, skill loads, and context edits.
- **Tools**: tool definitions grouped by the package that registered them, tool results still in context by tool, and skills in context.

## How it counts

The composition is rebuilt from the session branch, so it covers the whole session without storing anything. Each assistant message marks one request; the request's composition is everything in context before it. Compaction entries drop the messages before their kept entry and add the summary; context edits replace or drop their target.

Categories are system prompt, tool definitions, skills (the `<available_skills>` catalog, `/skill` invocations and `SKILL.md` reads), injected context (extension messages), user messages, assistant replies, tool results, and summaries.

Sizes are estimates: four characters per token, one token per CJK character, and a fixed cost per image. The header shows the provider-reported total next to the estimate and flags the ratio when they differ by more than 15%. Every request uses the current system prompt and active tools, because Pi does not record them per request.
