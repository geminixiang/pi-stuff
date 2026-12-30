---
name: research
description: Investigate a question against high-trust primary sources and capture the findings as a Markdown file in the repo. Use when the user wants a topic researched, docs or API facts gathered, or a decision tested with an empirical comparison or throwaway prototype.
license: MIT
metadata:
  author: Matt Pocock
  source: https://github.com/mattpocock/skills/tree/321658273cb1d20b76026717d027d505790106d4/skills/engineering/research
---

Delegate independent research to a background agent when available and authorized; otherwise use the same procedure directly.

Its job:

1. Investigate the question against **primary sources** (official docs, source code, specs, first-party APIs), not a secondary write-up of them. Follow every claim back to the source that owns it.
2. Write the findings to a single Markdown file, citing each claim's source.
3. Save it where the repo already keeps such notes; match the existing convention, and if there is none, put it somewhere sensible and say where.

## When a claim needs an experiment

State the decision, the current baseline, the metric and what result would change the recommendation. Run the cheapest discriminating check first. For a behavior question, exercise a small state transition; for a usability question, build one interactive path. Keep prototypes disposable and outside production code. Change one variable at a time, include a counterexample and stop once the decision is clear. Record versions, inputs, reproduction commands and limits. Separate measurements from documentation and inference.
