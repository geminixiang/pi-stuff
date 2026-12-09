import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  byTurn,
  CATEGORIES,
  CATEGORY_LABELS,
  type Category,
  type Composition,
  delta,
  formatTokens,
  type Item,
  signed,
  type Step,
  type Timeline,
} from "./timeline.ts";

export const TABS = ["trend", "items", "events", "tools"] as const;
export type Tab = (typeof TABS)[number];

export interface Meta {
  model?: string;
  contextWindow?: number;
  reserveTokens?: number;
  piEstimateTokens?: number | null;
}

export interface ViewState {
  tab: Tab;
  mode: "total" | "delta";
  granularity: "step" | "turn";
  selected: number | undefined;
  filter: Category | undefined;
  scroll: number;
}

const COLORS: Record<Category, ThemeColor> = {
  system: "mdHeading",
  tools: "accent",
  skill: "thinkingMax",
  inject: "mdLink",
  user: "success",
  assistant: "text",
  tool: "syntaxVariable",
  summary: "muted",
};

const CHART_ROWS = 8;
const LIST_ROWS = 14;

export function initialState(tab: Tab = "trend"): ViewState {
  return {
    tab,
    mode: "total",
    granularity: "step",
    selected: undefined,
    filter: undefined,
    scroll: 0,
  };
}

export function columnsOf(timeline: Timeline, state: ViewState): Step[] {
  const steps = state.granularity === "turn" ? byTurn(timeline.steps) : timeline.steps;
  return [...steps, timeline.live];
}

function visibleColumns(columns: Step[], width: number): { start: number; count: number } {
  const count = Math.max(1, Math.min(columns.length, width - 8));
  return { start: columns.length - count, count };
}

function percent(part: number, whole: number): string {
  return whole ? `${((part / whole) * 100).toFixed(1)}%` : "0.0%";
}

function compositionBar(
  theme: Theme,
  composition: Composition,
  total: number,
  width: number,
): string {
  let out = "";
  let used = 0;
  let acc = 0;
  for (const cat of CATEGORIES) {
    acc += composition[cat];
    const end = total ? Math.round((acc / total) * width) : 0;
    if (end > used) out += theme.fg(COLORS[cat], "█".repeat(end - used));
    used = Math.max(used, end);
  }
  return out + theme.fg("dim", "░".repeat(Math.max(0, width - used)));
}

function header(theme: Theme, timeline: Timeline, meta: Meta, width: number): string[] {
  const live = timeline.live;
  const window = meta.contextWindow;
  const estimate =
    meta.piEstimateTokens && meta.piEstimateTokens > 0 ? meta.piEstimateTokens : undefined;
  const used = estimate ?? live.total;
  const parts = [theme.bold("Context")];
  if (meta.model) parts.push(meta.model);
  parts.push(`≈${formatTokens(live.total)} session estimate`);
  if (estimate !== undefined) parts.push(`≈${formatTokens(estimate)} Pi estimate`);
  if (window) parts.push(`${percent(used, window)} of ${formatTokens(window)}`);
  const second: string[] = [`${timeline.steps.length} requests`, `${timeline.turns} turns`];
  const compactions = timeline.events.filter((event) => event.kind === "compaction").length;
  second.push(`${compactions} compactions`);
  if (window && meta.reserveTokens !== undefined) {
    const trigger = window - meta.reserveTokens;
    second.push(
      `compacts at ${formatTokens(trigger)} (${formatTokens(Math.max(0, trigger - used))} left)`,
    );
  }
  const cost = timeline.steps.reduce((sum, step) => sum + (step.usage?.cost ?? 0), 0);
  if (cost) second.push(`$${cost.toFixed(3)}`);
  const lines = [parts.join(theme.fg("dim", " · ")), theme.fg("dim", second.join(" · "))];
  if (window) {
    const barWidth = Math.max(10, width - 2);
    const scaled = Math.round((used / window) * barWidth);
    const trigger =
      meta.reserveTokens !== undefined
        ? Math.round(((window - meta.reserveTokens) / window) * barWidth)
        : -1;
    let bar = "";
    for (let i = 0; i < barWidth; i++)
      bar +=
        i === trigger
          ? theme.fg("error", "│")
          : i < scaled
            ? theme.fg("accent", "▰")
            : theme.fg("dim", "▱");
    lines.push(bar);
  }
  return lines;
}

function tabBar(theme: Theme, state: ViewState): string {
  const labels: Record<Tab, string> = {
    trend: "1 Trend",
    items: "2 Items",
    events: "3 Events",
    tools: "4 Tools",
  };
  return TABS.map((tab) =>
    tab === state.tab
      ? theme.bg("selectedBg", theme.bold(` ${labels[tab]} `))
      : theme.fg("muted", ` ${labels[tab]} `),
  ).join(" ");
}

function chart(
  theme: Theme,
  timeline: Timeline,
  state: ViewState,
  columns: Step[],
  width: number,
  selected: number,
  rows: number,
): string[] {
  const { start, count } = visibleColumns(columns, width);
  const shown = columns.slice(start, start + count);
  const nets = shown.map((step, i) =>
    i + start > 0 ? step.total - columns[i + start - 1].total : 0,
  );
  const lines: string[] = [];
  if (state.mode === "total") {
    const max = Math.max(1, ...shown.map((step) => step.total));
    for (let row = rows - 1; row >= 0; row--) {
      let line = "";
      for (let i = 0; i < shown.length; i++) {
        const step = shown[i];
        const cellTop = ((row + 1) / rows) * max;
        const cellMid = ((row + 0.5) / rows) * max;
        let cell = " ";
        if (step.total >= cellMid) {
          let acc = 0;
          let cat: Category | undefined;
          for (const c of CATEGORIES) {
            acc += step.composition[c];
            if (acc >= cellMid) {
              cat = c;
              break;
            }
          }
          cell = theme.fg(cat ? COLORS[cat] : "dim", step.total >= cellTop ? "█" : "▄");
        }
        line += i + start === selected ? theme.bg("selectedBg", cell) : cell;
      }
      const label = row === rows - 1 ? formatTokens(max) : row === 0 ? "0" : "";
      lines.push(`${label.padStart(6)} ${line}`);
    }
  } else {
    const max = Math.max(1, ...nets.map(Math.abs));
    const half = rows / 2;
    for (let row = half - 1; row >= -half; row--) {
      let line = "";
      for (let i = 0; i < shown.length; i++) {
        const net = nets[i];
        const level = (net / max) * half;
        let cell = " ";
        if (row >= 0 && level > row) cell = theme.fg("success", level >= row + 1 ? "█" : "▄");
        if (row < 0 && level < row + 1) cell = theme.fg("error", level <= row ? "█" : "▀");
        line += i + start === selected ? theme.bg("selectedBg", cell) : cell;
      }
      const label =
        row === half - 1
          ? `+${formatTokens(max)}`
          : row === -half
            ? `-${formatTokens(max)}`
            : row === 0
              ? "0"
              : "";
      lines.push(`${label.padStart(6)} ${line}`);
    }
  }
  let marks = "";
  for (let i = 0; i < shown.length; i++) {
    const step = shown[i];
    const prev = i + start > 0 ? columns[i + start - 1] : undefined;
    const compacted = timeline.events.some(
      (event) =>
        event.kind === "compaction" &&
        (event.step === step.index ||
          (prev && event.step > prev.index && event.step <= step.index)),
    );
    const mark = compacted
      ? theme.fg("error", "✂")
      : step.entryId === "live"
        ? theme.fg("accent", "▲")
        : " ";
    marks += i + start === selected ? theme.bg("selectedBg", mark) : mark;
  }
  const estimates = shown
    .map((step, i) => {
      const mark = step.usage ? " " : theme.fg("dim", "≈");
      return i + start === selected ? theme.bg("selectedBg", mark) : mark;
    })
    .join("");
  lines.push(`       ${marks}`, `       ${estimates}`);
  return lines;
}

function chartLegend(theme: Theme, state: ViewState, width: number) {
  const lines = ["Categories estimated from session records"];
  const legend =
    state.mode === "total"
      ? CATEGORIES.map((cat) => `${theme.fg(COLORS[cat], "■")} ${CATEGORY_LABELS[cat]}`)
      : [`${theme.fg("success", "■")} Added`, `${theme.fg("error", "■")} Removed`];
  legend.push(
    `${theme.fg("error", "✂")} Compaction`,
    `${theme.fg("accent", "▲")} Live`,
    "≈ Estimated total",
  );
  let row = "";
  for (const item of legend) {
    if (row && visibleWidth(row) + 2 + visibleWidth(item) > width) {
      lines.push(row);
      row = "";
    }
    row += row ? `  ${item}` : item;
  }
  if (row) lines.push(row);
  return lines;
}

function stepDetail(
  theme: Theme,
  columns: Step[],
  selected: number,
  state: ViewState,
  width: number,
): string[] {
  const step = columns[selected];
  const previous = selected > 0 ? columns[selected - 1] : undefined;
  const diff = delta(step.composition, previous?.composition);
  const unit = state.granularity === "turn" ? "turn" : "request";
  const title =
    step.entryId === "live"
      ? "Next request (live)"
      : `${unit} ${selected + 1}/${columns.length - 1} · turn ${step.turn}${step.time ? ` · ${stamp(step.time)}` : ""}`;
  const totalChange = previous ? ` · ${signed(step.total - previous.total)} vs previous` : "";
  const source = step.usage ? "provider reported" : "session estimate";
  const lines = [
    theme.bold(title),
    `Total ${formatTokens(step.total)} tokens · ${source}${totalChange}`,
  ];
  lines.push(
    compositionBar(theme, step.composition, step.total, Math.max(10, Math.min(60, width - 2))),
  );
  const labelWidth = Math.max(...Object.values(CATEGORY_LABELS).map((label) => label.length));
  for (const cat of CATEGORIES) {
    const tokens = step.composition[cat];
    const change = diff ? diff[cat] : 0;
    const changeText =
      diff && change
        ? change > 0
          ? theme.fg("success", signed(change))
          : theme.fg("error", signed(change))
        : "";
    lines.push(
      `${theme.fg(COLORS[cat], "■")} ${CATEGORY_LABELS[cat].padEnd(labelWidth)} ${formatTokens(tokens).padStart(7)} ${percent(tokens, step.total).padStart(6)}  ${changeText}`,
    );
  }
  if (step.usage) {
    const usage = step.usage;
    lines.push(
      theme.fg(
        "dim",
        `  Cache hit ${percent(usage.cacheRead, usage.prompt)} · output ${formatTokens(usage.output)}${usage.cost ? ` · ${usage.cost.toFixed(4)}` : ""}`,
      ),
    );
  }
  const added = [...step.added].sort((a, b) => b.tokens - a.tokens);
  if (added.length || step.removed) {
    const parts = added
      .slice(0, 4)
      .map(
        (item) => `${theme.fg(COLORS[item.cat], "+")}${formatTokens(item.tokens)} ${item.label}`,
      );
    if (added.length > 4) parts.push(`+${added.length - 4} more`);
    if (step.removed) parts.push(theme.fg("error", `-${formatTokens(step.removed)} removed`));
    lines.push(theme.bold("Since previous"), ...parts.map((part) => `  ${part}`));
  }
  return lines;
}

function itemRows(timeline: Timeline, state: ViewState): Item[] {
  const items = [...timeline.items].reverse();
  return items.filter((item) => item.tokens > 0 && (!state.filter || item.cat === state.filter));
}

function itemsView(theme: Theme, timeline: Timeline, state: ViewState): string[] {
  const rows = itemRows(timeline, state);
  const filter = state.filter ? CATEGORY_LABELS[state.filter] : "all";
  const total = rows.reduce((sum, item) => sum + item.tokens, 0);
  const lines = [
    theme.fg(
      "dim",
      `newest first · filter: ${filter} (c to cycle) · ${rows.length} items · ≈${formatTokens(total)}`,
    ),
  ];
  const position = new Map(timeline.items.map((item, index) => [item, index + 1]));
  for (const item of rows.slice(state.scroll, state.scroll + LIST_ROWS)) {
    lines.push(
      `${`#${position.get(item)}`.padStart(5)} ${theme.fg(COLORS[item.cat], "■")} ${formatTokens(item.tokens).padStart(6)}  ${theme.fg("dim", `r${item.step + 1}`.padEnd(5))} ${item.label}`,
    );
  }
  if (rows.length > state.scroll + LIST_ROWS)
    lines.push(theme.fg("dim", `  … ${rows.length - state.scroll - LIST_ROWS} more (↓)`));
  lines.push(
    theme.fg(
      "dim",
      `   +system prompt ≈${formatTokens(timeline.live.composition.system)} · tool definitions ≈${formatTokens(timeline.live.composition.tools)} · skill catalog ≈${formatTokens(timeline.skillCatalog)}`,
    ),
  );
  return lines;
}

function stamp(time: number): string {
  if (!time) return "";
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function eventsView(theme: Theme, timeline: Timeline, state: ViewState): string[] {
  if (timeline.events.length === 0)
    return [theme.fg("dim", "No compactions, model switches, skill loads, or context edits yet.")];
  const rows = [...timeline.events].reverse().map((event) => {
    const when = theme.fg("dim", stamp(event.time).padEnd(12));
    const at = theme.fg("dim", `r${event.step + 1}`.padEnd(5));
    switch (event.kind) {
      case "compaction":
        return `${when}${at} ${theme.fg("error", "✂ compaction")}  ${formatTokens(event.tokensBefore)} before · ${event.removed} items · freed ≈${formatTokens(event.freed)}`;
      case "branch":
        return `${when}${at} ${theme.fg("warning", "⎇ branch summary")}  ≈${formatTokens(event.tokens)}`;
      case "model":
        return `${when}${at} ${theme.fg("accent", "⇄ model")}  ${event.from ?? "?"} → ${event.to}`;
      case "skill":
        return `${when}${at} ${theme.fg("warning", "✦ skill")}  ${event.name} ≈${formatTokens(event.tokens)}`;
      case "edit":
        return `${when}${at} ${theme.fg("muted", "✎ context edit")}  ${signed(event.tokens)}`;
    }
  });
  return rows.slice(state.scroll, state.scroll + LIST_ROWS + 4);
}

function grouped(entries: Map<string, number>): [string, number][] {
  return [...entries.entries()].sort((a, b) => b[1] - a[1]);
}

function toolsView(theme: Theme, timeline: Timeline, state: ViewState, width: number): string[] {
  const lines: string[] = [];
  const bySource = new Map<string, number>();
  for (const tool of timeline.tools)
    bySource.set(tool.source, (bySource.get(tool.source) ?? 0) + tool.tokens);
  const results = new Map<string, { tokens: number; count: number }>();
  const skills = new Map<string, number>();
  for (const item of timeline.items) {
    if (item.cat === "tool" && item.tool) {
      const current = results.get(item.tool) ?? { tokens: 0, count: 0 };
      results.set(item.tool, { tokens: current.tokens + item.tokens, count: current.count + 1 });
    }
    if (item.cat === "skill" && item.skill)
      skills.set(item.skill, (skills.get(item.skill) ?? 0) + item.tokens);
  }
  const half = Math.max(30, Math.floor(width / 2) - 1);
  const left = [theme.bold("Tool definitions by source")];
  for (const [source, tokens] of grouped(bySource)) {
    left.push(
      `${formatTokens(tokens).padStart(6)}  ${source} ${theme.fg("dim", `(${timeline.tools.filter((tool) => tool.source === source).length})`)}`,
    );
  }
  left.push("", theme.bold("Largest definitions"));
  for (const tool of timeline.tools.slice(0, 8))
    left.push(`${formatTokens(tool.tokens).padStart(6)}  ${tool.name}`);
  const right = [theme.bold("Live tool results by tool")];
  for (const [name, { tokens, count }] of [...results.entries()].sort(
    (a, b) => b[1].tokens - a[1].tokens,
  ))
    right.push(`${formatTokens(tokens).padStart(6)}  ${name} ${theme.fg("dim", `×${count}`)}`);
  if (results.size === 0) right.push(theme.fg("dim", "  none"));
  right.push("", theme.bold("Skills in context"));
  if (timeline.skillCatalog)
    right.push(
      `${formatTokens(timeline.skillCatalog).padStart(6)}  ${theme.fg("dim", "catalog in system prompt")}`,
    );
  for (const [name, tokens] of grouped(skills))
    right.push(`${formatTokens(tokens).padStart(6)}  ${name}`);
  const rows = Math.max(left.length, right.length);
  for (let i = 0; i < rows; i++) {
    const l = truncateToWidth(left[i] ?? "", half);
    lines.push(l + " ".repeat(Math.max(1, half - visibleWidth(l) + 1)) + (right[i] ?? ""));
  }
  return lines.slice(state.scroll);
}

export function render(
  theme: Theme,
  timeline: Timeline,
  meta: Meta,
  state: ViewState,
  width: number,
  height = Infinity,
): string[] {
  const columns = columnsOf(timeline, state);
  const selected = Math.min(state.selected ?? columns.length - 1, columns.length - 1);
  const lines = [...header(theme, timeline, meta, width), "", tabBar(theme, state), ""];
  if (state.tab === "trend") {
    const legend = chartLegend(theme, state, width);
    const [title, total, ...detail] = stepDetail(theme, columns, selected, state, width);
    const hints = `←/→ request · ↑/↓ details · m ${state.mode === "total" ? "delta" : "total"} · g ${state.granularity === "step" ? "turns" : "requests"} · 1–4/Tab · q close`;
    const room = height - lines.length - legend.length - 6;
    const rows = Math.min(CHART_ROWS, Math.max(0, Math.floor(room / 4) * 2));
    if (rows > 0)
      lines.push(...chart(theme, timeline, state, columns, width, selected, rows), ...legend);
    lines.push(title, total);
    const available = Math.max(0, height - lines.length - 1);
    const offset = Math.min(state.scroll, Math.max(0, detail.length - available));
    state.scroll = offset;
    lines.push(...detail.slice(offset, offset + available), theme.fg("dim", hints));
    return lines.map((line) => truncateToWidth(line, width));
  } else if (state.tab === "items") lines.push(...itemsView(theme, timeline, state));
  else if (state.tab === "events") lines.push(...eventsView(theme, timeline, state));
  else lines.push(...toolsView(theme, timeline, state, width));
  const hints = state.tab === "items" ? "↑/↓ scroll · c category" : "↑/↓ scroll";
  lines.push("", theme.fg("dim", `${hints} · 1-4/tab switch · q close`));
  return lines.map((line) => truncateToWidth(line, width));
}

export function handleKey(
  data: string,
  state: ViewState,
  timeline: Timeline,
  width: number,
): "close" | "redraw" | undefined {
  if (matchesKey(data, "escape") || data === "q") return "close";
  const index = ["1", "2", "3", "4"].indexOf(data);
  if (index >= 0) {
    state.tab = TABS[index];
    state.scroll = 0;
    return "redraw";
  }
  if (matchesKey(data, "tab")) {
    state.tab = TABS[(TABS.indexOf(state.tab) + 1) % TABS.length];
    state.scroll = 0;
    return "redraw";
  }
  if (state.tab === "trend") {
    const columns = columnsOf(timeline, state);
    const { start } = visibleColumns(columns, width);
    const current = Math.min(state.selected ?? columns.length - 1, columns.length - 1);
    if (matchesKey(data, "down") || matchesKey(data, "pageDown")) {
      state.scroll += matchesKey(data, "down") ? 1 : LIST_ROWS;
      return "redraw";
    }
    if (matchesKey(data, "up") || matchesKey(data, "pageUp")) {
      state.scroll = Math.max(0, state.scroll - (matchesKey(data, "up") ? 1 : LIST_ROWS));
      return "redraw";
    }
    if (matchesKey(data, "left")) state.selected = Math.max(start, current - 1);
    else if (matchesKey(data, "right")) state.selected = Math.min(columns.length - 1, current + 1);
    else if (matchesKey(data, "home")) state.selected = start;
    else if (matchesKey(data, "end")) state.selected = undefined;
    else if (data === "m") state.mode = state.mode === "total" ? "delta" : "total";
    else if (data === "g") {
      state.granularity = state.granularity === "step" ? "turn" : "step";
      state.selected = undefined;
    } else return undefined;
    state.scroll = 0;
    return "redraw";
  }
  if (matchesKey(data, "down")) state.scroll += 1;
  else if (matchesKey(data, "up")) state.scroll = Math.max(0, state.scroll - 1);
  else if (matchesKey(data, "pageDown")) state.scroll += LIST_ROWS;
  else if (matchesKey(data, "pageUp")) state.scroll = Math.max(0, state.scroll - LIST_ROWS);
  else if (data === "c" && state.tab === "items") {
    const order: (Category | undefined)[] = [
      undefined,
      ...CATEGORIES.filter((cat) => cat !== "system" && cat !== "tools"),
    ];
    state.filter = order[(order.indexOf(state.filter) + 1) % order.length];
    state.scroll = 0;
  } else return undefined;
  return "redraw";
}
