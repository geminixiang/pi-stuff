---
name: issue
description: Use when writing an issue that explains a bug, incident, or proposed improvement and makes the follow-up actionable.
---

# Issue

Use [commit](../commit/SKILL.md) for the title (an issue that tracks a group of other issues is titled `Epic: <summary>`), this skill for the problem and evidence, and [pr](../pr/SKILL.md) for the argument for a change. Follow repository rules and templates first, including any required title prefix. Follow the user's writing-style skill if one is available. Use [evidence-chain](../evidence-chain/SKILL.md) to distinguish observations, inferences, and unknowns.

1. **Lead with two sentences.** Name the affected layer and concrete impact, then explain what amplified it or made it worth fixing. For a request rather than an incident, name the gap and who it affects.
2. **Reconstruct incidents in UTC.** Use a short table with time, event, and evidence. Link each referenced deployment, run, alert, or other external artifact. Record only what the evidence supports.
3. **Show the cause in order.** Quote the smallest triggering code or query, explain the mechanism in one plain sentence, show the actual production output in a fenced block, then show a controlled comparison that tests the explanation. For example, show an abbreviated scan plan and compare the same query with only the index changed. Redact sensitive material; if production output or a comparison is unavailable, say so rather than substituting a guess.
4. **Bound the finding.** Say when it does not apply and include counterexamples if observed. Put relevant prior incidents in a `> [!NOTE]` block and correct any earlier interpretation the new evidence disproves.
5. **Make remedies checkable.** Use Markdown checkboxes for actions with verifiable outcomes. Justify thresholds with measurements or history (a small table if helpful), including the cost of setting them too low or too high.
6. **Separate scope from follow-up.** Under “Out of scope,” name the owning team or component and link the existing tracking issue for each deferred item.

Use only the sections the issue needs. Never paste private evidence into a public tracker.
