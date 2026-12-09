import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { buildTimeline, type RawEntry, type Timeline } from "./timeline.ts";
import { handleKey, initialState, type Meta, render, type Tab, TABS } from "./view.ts";

const PLAIN = {
  fg: (_: string, text: string) => text,
  bg: (_: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

type CompactionSettings = {
  enabled?: boolean;
  reserveTokens?: number;
  modelOverrides?: Record<string, { reserveTokens?: number }>;
};

export function compactionReserve(
  settings: CompactionSettings | undefined,
  model?: { provider: string; id: string },
) {
  if (settings?.enabled === false) return undefined;
  const override = model
    ? settings?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens
    : undefined;
  return override ?? settings?.reserveTokens ?? 16384;
}

export default function contextExtension(pi: ExtensionAPI) {
  function load(ctx: ExtensionContext): { timeline: Timeline; meta: Meta } {
    const active = new Set(pi.getActiveTools());
    const tools = pi.getAllTools().filter((tool) => active.has(tool.name));
    const entries = ctx.sessionManager.getBranch() as unknown as RawEntry[];
    const timeline = buildTimeline(entries, { systemPrompt: ctx.getSystemPrompt(), tools });
    const usage = ctx.getContextUsage();
    const compaction = (pi.getSettings() as { compaction?: CompactionSettings }).compaction;
    return {
      timeline,
      meta: {
        model: ctx.model?.id,
        contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow,
        reserveTokens: compactionReserve(compaction, ctx.model),
        piEstimateTokens: usage?.tokens,
      },
    };
  }

  pi.registerCommand("context", {
    description: "Show what fills the context window and how it changed",
    getArgumentCompletions: (prefix) =>
      TABS.filter((tab) => tab.startsWith(prefix)).map((tab) => ({ value: tab, label: tab })),
    handler: async (args, ctx) => {
      const arg = args.trim();
      const tab = (TABS as readonly string[]).includes(arg) ? (arg as Tab) : "trend";
      const { timeline, meta } = load(ctx);
      const state = initialState(tab);
      if (ctx.mode !== "tui") {
        const text = stripVTControlCharacters(render(PLAIN, timeline, meta, state, 100).join("\n"));
        if (ctx.hasUI) ctx.ui.notify(text, "info");
        else process.stdout.write(`${text}\n`);
        return;
      }
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        let cache: { width: number; height: number; lines: string[] } | undefined;
        return {
          render: (width: number) => {
            const height = Math.max(1, tui.terminal.rows - 4);
            if (!cache || cache.width !== width || cache.height !== height)
              cache = { width, height, lines: render(theme, timeline, meta, state, width, height) };
            return cache.lines;
          },
          handleInput: (data: string) => {
            const result = handleKey(data, state, timeline, cache?.width ?? 80);
            if (result === "close") done();
            else if (result === "redraw") {
              cache = undefined;
              tui.requestRender();
            }
          },
          invalidate: () => {
            cache = undefined;
          },
        };
      });
    },
  });
}
