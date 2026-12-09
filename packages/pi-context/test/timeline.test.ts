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
import { initialState, render } from "../extensions/view.ts";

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
  assert.equal(first.composition.user, 10);
  assert.equal(first.composition.tool, 0);
  assert.equal(first.composition.skill, 30);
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
