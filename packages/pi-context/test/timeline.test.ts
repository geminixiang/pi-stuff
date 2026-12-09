import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  buildTimeline,
  byTurn,
  CATEGORY_LABELS,
  type RawEntry,
  toolSource,
} from "../extensions/timeline.ts";
import { handleKey, initialState, render } from "../extensions/view.ts";
import { compactionReserve } from "../extensions/index.ts";

const header = {
  systemPrompt: `${"s".repeat(400)}<available_skills>${"k".repeat(80)}</available_skills>`,
  tools: [{ name: "read", description: "d".repeat(36), sourceInfo: { path: "builtin:read" } }],
};

test("trend legends name the visible data in total and delta modes at narrow widths", () => {
  const theme = {
    fg: (_: string, text: string) => text,
    bg: (_: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme;
  const timeline = buildTimeline([], header);
  const state = initialState();
  const total = render(theme, timeline, {}, state, 40).join("\n");
  for (const category of Object.values(CATEGORY_LABELS)) assert.ok(total.includes(`■ ${category}`));
  assert.match(total, /✂ Compaction/);
  assert.match(total, /▲ Live/);
  state.mode = "delta";
  const delta = render(theme, timeline, {}, state, 40).join("\n");
  assert.match(delta, /■ Added  ■ Removed/);
});

const user = (id: string, text: string): RawEntry => ({
  id,
  type: "message",
  message: { role: "user", content: text },
});
const assistant = (id: string, content: unknown[], usage?: object, model = "m1"): RawEntry => ({
  id,
  type: "message",
  message: { role: "assistant", content, model, usage: usage as never },
});
const result = (id: string, callId: string, text: string): RawEntry => ({
  id,
  type: "message",
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text }],
  },
});

test("snapshots each request's composition before the reply", () => {
  const timeline = buildTimeline(
    [
      user("u1", "u".repeat(40)),
      assistant(
        "a1",
        [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } }],
        { input: 100, cacheRead: 50, cacheWrite: 0, output: 10 },
      ),
      result("r1", "c1", "r".repeat(400)),
      assistant("a2", [{ type: "text", text: "a".repeat(40) }]),
    ],
    header,
  );
  assert.equal(timeline.steps.length, 2);
  const [first, second] = timeline.steps;
  assert.equal(first.total, 150);
  assert.equal(first.composition.tool, 0);
  assert.equal(
    Object.values(first.composition).reduce((sum, amount) => sum + amount, 0),
    150,
  );
  assert.equal(first.usage?.prompt, 150);
  assert.equal(second.composition.tool, 100);
  assert.deepEqual(
    second.added.map((item) => item.cat),
    ["assistant", "tool"],
  );
  assert.equal(timeline.live.composition.assistant, 16);
  assert.equal(timeline.turns, 1);
});

test("classifies skill invocations and SKILL.md reads as skills", () => {
  const timeline = buildTimeline(
    [
      user("u1", '<skill name="commit" location="/s/commit/SKILL.md">\nbody\n</skill>'),
      assistant("a1", [
        {
          type: "toolCall",
          id: "c1",
          name: "read",
          arguments: { path: "/x/skills/research/SKILL.md" },
        },
      ]),
      result("r1", "c1", "r".repeat(40)),
    ],
    header,
  );
  const skills = timeline.items.filter((item) => item.cat === "skill").map((item) => item.skill);
  assert.deepEqual(skills, ["commit", "research"]);
  assert.equal(timeline.events.filter((event) => event.kind === "skill").length, 2);
});

test("compaction drops items before the kept entry and records freed tokens", () => {
  const timeline = buildTimeline(
    [
      user("u1", "u".repeat(4000)),
      assistant("a1", [{ type: "text", text: "a".repeat(4000) }]),
      user("u2", "v".repeat(40)),
      {
        id: "k1",
        type: "compaction",
        summary: "s".repeat(80),
        firstKeptEntryId: "u2",
        tokensBefore: 3000,
      },
      assistant("a2", [{ type: "text", text: "b".repeat(40) }]),
    ],
    header,
  );
  const compaction = timeline.events.find((event) => event.kind === "compaction");
  assert.ok(compaction && compaction.kind === "compaction");
  assert.equal(compaction.removed, 2);
  assert.equal(compaction.freed, 2000 - 20);
  const last = timeline.steps[1];
  assert.equal(last.removed, 2000);
  assert.equal(last.composition.summary, 20);
  assert.equal(last.composition.user, 10);
});

test("context edits replace or drop an item", () => {
  const timeline = buildTimeline(
    [
      user("u1", "u".repeat(400)),
      { id: "e1", type: "context_edit", targetId: "u1", replacement: { content: "short" } },
      assistant("a1", [{ type: "text", text: "ok" }]),
    ],
    header,
  );
  assert.equal(timeline.steps[0].composition.user, 2);
  assert.equal(timeline.steps[0].removed, 98);
});

test("records model switches and folds steps by turn", () => {
  const timeline = buildTimeline(
    [
      user("u1", "hi"),
      assistant("a1", [{ type: "toolCall", id: "c1", name: "read", arguments: {} }]),
      result("r1", "c1", "x"),
      assistant("a2", [{ type: "text", text: "done" }], undefined, "m2"),
      user("u2", "again"),
      assistant("a3", [{ type: "text", text: "ok" }], undefined, "m2"),
    ],
    header,
  );
  assert.deepEqual(
    timeline.events
      .filter((event) => event.kind === "model")
      .map((event) => event.kind === "model" && event.to),
    ["m2"],
  );
  const turns = byTurn(timeline.steps);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].entryId, "a2");
});

test("reported prompts reverse a misleading session estimate, including at 80×24", () => {
  const entries = [
    user("u1", "u".repeat(400)),
    assistant("a1", [], { input: 8765, cacheRead: 20000, cacheWrite: 1000 }),
    user("u2", "tool output ".repeat(100)),
    assistant("a2", [], { input: 5013, cacheRead: 19000, cacheWrite: 1000 }),
  ];
  const estimated = buildTimeline(
    entries.map((entry) =>
      entry.message?.role === "assistant"
        ? { ...entry, message: { ...entry.message, usage: undefined } }
        : entry,
    ),
    header,
  );
  assert.ok(estimated.steps[1].total > estimated.steps[0].total);
  const timeline = buildTimeline(entries, header);
  assert.deepEqual(
    timeline.steps.map((step) => step.total),
    [29765, 25013],
  );
  for (const step of timeline.steps)
    assert.equal(
      Object.values(step.composition).reduce((sum, amount) => sum + amount, 0),
      step.total,
    );
  const theme = {
    fg: (_: string, s: string) => s,
    bg: (_: string, s: string) => s,
    bold: (s: string) => s,
  } as Theme;
  const state = initialState();
  state.selected = 1;
  const viewport = () =>
    render(theme, timeline, { contextWindow: 400000, reserveTokens: 244000 }, state, 80, 24);
  const result = viewport();
  assert.ok(result.length <= 24);
  assert.match(result.join("\n"), /Total 25\.0k tokens · provider reported · -4\.8k vs previous/);
  assert.match(result.join("\n"), /Categories estimated from session records/);
  assert.match(result.join("\n"), /compacts at 156\.0k/);
  assert.match(result.at(-1)!, /←\/→ request.*q close/);
  assert.equal(handleKey("\x1b[6~", state, timeline, 80), "redraw");
  assert.notDeepEqual(viewport(), result);
  assert.match(viewport().join("\n"), /Total 25\.0k tokens · provider reported/);
  state.mode = "delta";
  const delta = viewport();
  const zero = delta.findIndex((line) => line.startsWith("     0 "));
  assert.ok(
    zero >= 0 && delta.slice(zero + 1, zero + 5).some((line) => /[█▀]/.test(line[8] ?? "")),
  );
});

test("consecutive compactions retain only the latest compaction summary", () => {
  const timeline = buildTimeline(
    [
      user("u1", "first"),
      assistant("a1", [{ type: "text", text: "reply" }]),
      user("u2", "kept"),
      { id: "c1", type: "compaction", summary: "s".repeat(80), firstKeptEntryId: "u2" },
      { id: "c2", type: "compaction", summary: "s".repeat(40), firstKeptEntryId: "u2" },
      assistant("a2", [{ type: "text", text: "done" }]),
    ],
    header,
  );
  assert.deepEqual(
    timeline.items.filter((item) => item.cat === "summary").map((item) => item.id),
    ["c2"],
  );
  assert.equal(timeline.steps[1].composition.summary, 10);
});

test("an edited context without usage stays estimated, and model reserve overrides are scoped", () => {
  const timeline = buildTimeline(
    [
      user("u1", "u".repeat(400)),
      { id: "e1", type: "context_edit", targetId: "u1", replacement: { content: "short" } },
      assistant("a1", [], { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }),
    ],
    header,
  );
  const theme = {
    fg: (_: string, s: string) => s,
    bg: (_: string, s: string) => s,
    bold: (s: string) => s,
  } as Theme;
  const state = initialState();
  state.selected = 0;
  const text = render(theme, timeline, { piEstimateTokens: 85500 }, state, 80).join("\n");
  assert.match(text, /85\.5k Pi estimate/);
  assert.match(text, /Total \d+ tokens · session estimate/);
  assert.doesNotMatch(text, /reported/);
  assert.doesNotMatch(
    render(theme, timeline, { piEstimateTokens: 0 }, state, 80).join("\n"),
    /Pi estimate|reported/,
  );
  const settings = {
    reserveTokens: 19200,
    modelOverrides: { "lab/large": { reserveTokens: 244000 }, "lab/zero": { reserveTokens: 0 } },
  };
  assert.equal(compactionReserve(settings, { provider: "lab", id: "large" }), 244000);
  assert.equal(compactionReserve(settings, { provider: "lab", id: "zero" }), 0);
  assert.equal(compactionReserve(settings, { provider: "other", id: "large" }), 19200);
  assert.equal(compactionReserve(undefined), 16384);
  assert.equal(
    compactionReserve({ ...settings, enabled: false }, { provider: "lab", id: "large" }),
    undefined,
  );
});

test("names tool sources", () => {
  assert.equal(toolSource({ name: "a", sourceInfo: { path: "builtin:read" } }), "builtin");
  assert.equal(toolSource({ name: "mcp__docs__search" }), "mcp:docs");
  assert.equal(
    toolSource({ name: "a", sourceInfo: { path: "/x/node_modules/@narumitw/pi-goal/index.ts" } }),
    "@narumitw/pi-goal",
  );
  assert.equal(
    toolSource({
      name: "a",
      sourceInfo: { path: "/r/Github/pi-subagents/src/i.ts", source: "../../Github/pi-subagents" },
    }),
    "pi-subagents",
  );
});
