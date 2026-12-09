export const CATEGORIES = [
  "system",
  "tools",
  "skill",
  "inject",
  "user",
  "assistant",
  "tool",
  "summary",
] as const;
export type Category = (typeof CATEGORIES)[number];
export type Composition = Record<Category, number>;

export const CATEGORY_LABELS: Record<Category, string> = {
  system: "System prompt",
  tools: "Tool definitions",
  skill: "Skills",
  inject: "Injected context",
  user: "User messages",
  assistant: "Assistant replies",
  tool: "Tool results",
  summary: "Summaries",
};

export interface Item {
  id: string;
  cat: Category;
  tokens: number;
  label: string;
  step: number;
  tool?: string;
  skill?: string;
}

export interface Usage {
  prompt: number;
  cacheRead: number;
  output: number;
  cost: number;
}

export interface Step {
  index: number;
  turn: number;
  entryId: string;
  time: number;
  model?: string;
  composition: Composition;
  total: number;
  usage?: Usage;
  added: Item[];
  removed: number;
}

export type ContextEvent =
  | {
      kind: "compaction";
      step: number;
      time: number;
      tokensBefore: number;
      freed: number;
      removed: number;
    }
  | { kind: "branch"; step: number; time: number; tokens: number }
  | { kind: "model"; step: number; time: number; from?: string; to: string }
  | { kind: "skill"; step: number; time: number; name: string; tokens: number }
  | { kind: "edit"; step: number; time: number; tokens: number };

export interface ToolDefinition {
  name: string;
  source: string;
  tokens: number;
}

export interface Timeline {
  steps: Step[];
  live: Step;
  events: ContextEvent[];
  items: Item[];
  tools: ToolDefinition[];
  skillCatalog: number;
  turns: number;
}

export interface Header {
  systemPrompt: string;
  tools: ToolLike[];
}

export interface ToolLike {
  name: string;
  description?: string;
  parameters?: unknown;
  promptGuidelines?: unknown;
  sourceInfo?: { path?: string; source?: string };
}

type Block = {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  arguments?: unknown;
};
type RawMessage = {
  role?: string;
  content?: unknown;
  summary?: string;
  toolName?: string;
  toolCallId?: string;
  command?: string;
  output?: string;
  excludeFromContext?: boolean;
  customType?: string;
  model?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
  };
};
export type RawEntry = {
  id: string;
  type: string;
  timestamp?: string;
  message?: RawMessage;
  customType?: string;
  content?: unknown;
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  targetId?: string;
  replacement?: { content: unknown } | null;
};

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1200;
const SKILL_CATALOG = /<available_skills>[\s\S]*?<\/available_skills>/;
const SKILL_BLOCK = /^<skill name="([^"]+)"/;

const WIDE = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/g;

export function estimate(text: string): number {
  const wide = text.match(WIDE)?.length ?? 0;
  return Math.ceil((text.length - wide) / CHARS_PER_TOKEN + wide);
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function contentTokens(content: unknown): number {
  if (typeof content === "string") return estimate(content);
  if (!Array.isArray(content)) return estimate(stringify(content));
  let tokens = 0;
  for (const block of content as Block[]) {
    if (block.type === "image") tokens += IMAGE_TOKENS;
    else if (block.type === "thinking") tokens += estimate(block.thinking ?? "");
    else if (block.type === "toolCall")
      tokens += estimate(`${block.name ?? ""}${stringify(block.arguments)}`);
    else tokens += estimate(block.text ?? stringify(block));
  }
  return tokens;
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const block of content as Block[])
    if (block.type === "text" && block.text?.trim()) return block.text;
  return "";
}

function preview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 80);
}

export function toolSource(tool: ToolLike): string {
  if (tool.name.startsWith("mcp__")) {
    const cut = tool.name.lastIndexOf("__");
    if (cut > 5) return `mcp:${tool.name.slice(5, cut)}`;
  }
  const path = tool.sourceInfo?.path ?? "";
  if (path.startsWith("builtin:")) return "builtin";
  const pkg = path.match(/(?:node_modules|packages)\/((?:@[^/]+\/)?[^/]+)/);
  if (pkg) return pkg[1];
  const git = path.match(/git\/[^/]+\/[^/]+\/([^/]+)/);
  if (git) return git[1];
  const source = tool.sourceInfo?.source;
  if (!source) return "unknown";
  return source.replace(/\/+$/, "").split("/").pop() || source;
}

export function toolTokens(tool: ToolLike): number {
  return estimate(
    `${tool.name}${tool.description ?? ""}${stringify(tool.parameters)}${stringify(tool.promptGuidelines)}`,
  );
}

function emptyComposition(): Composition {
  return Object.fromEntries(CATEGORIES.map((cat) => [cat, 0])) as Composition;
}

function skillOfPath(path: unknown): string | undefined {
  if (typeof path !== "string" || !/(^|\/)SKILL\.md$/.test(path)) return undefined;
  const parts = path.split("/");
  return parts[parts.length - 2] || "skill";
}

function usageOf(message: RawMessage): Usage | undefined {
  const usage = message.usage;
  if (!usage) return undefined;
  const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (prompt === 0 && !usage.output) return undefined;
  return {
    prompt,
    cacheRead: usage.cacheRead ?? 0,
    output: usage.output ?? 0,
    cost: usage.cost?.total ?? 0,
  };
}

export function buildTimeline(entries: RawEntry[], header: Header): Timeline {
  const catalog = header.systemPrompt.match(SKILL_CATALOG)?.[0] ?? "";
  const skillCatalog = catalog ? estimate(catalog) : 0;
  const systemTokens = estimate(header.systemPrompt) - skillCatalog;
  const tools = header.tools.map((tool) => ({
    name: tool.name,
    source: toolSource(tool),
    tokens: toolTokens(tool),
  }));
  tools.sort((a, b) => b.tokens - a.tokens);
  const toolsTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0);

  const order = new Map(entries.map((entry, index) => [entry.id, index]));
  let live: Item[] = [];
  const steps: Step[] = [];
  const events: ContextEvent[] = [];
  const calls = new Map<string, { name: string; args: unknown }>();
  let pendingAdded: Item[] = [];
  let pendingRemoved = 0;
  let lastCompaction: string | undefined;
  let turn = 0;
  let model: string | undefined;

  const snapshot = (entryId: string, time: number, usage?: Usage): Step => {
    const composition = emptyComposition();
    composition.system = systemTokens;
    composition.tools = toolsTokens;
    composition.skill = skillCatalog;
    for (const item of live) composition[item.cat] += item.tokens;
    const estimate = CATEGORIES.reduce((sum, cat) => sum + composition[cat], 0);
    const total = usage?.prompt ?? estimate;
    if (usage && estimate) {
      let unscaled = 0;
      let scaled = 0;
      for (const cat of CATEGORIES) {
        unscaled += composition[cat];
        const end = Math.round((unscaled / estimate) * total);
        composition[cat] = end - scaled;
        scaled = end;
      }
    }
    return {
      index: steps.length,
      turn,
      entryId,
      time,
      model,
      composition,
      total,
      usage,
      added: pendingAdded,
      removed: pendingRemoved,
    };
  };

  const add = (item: Omit<Item, "step">) => {
    const full = { ...item, step: steps.length };
    live.push(full);
    pendingAdded.push(full);
    return full;
  };

  for (const entry of entries) {
    const time = entry.timestamp ? Date.parse(entry.timestamp) : 0;
    const message = entry.message;
    if (entry.type === "message" && message) {
      switch (message.role) {
        case "user": {
          const text = firstText(message.content);
          const skill = text.match(SKILL_BLOCK)?.[1];
          turn += 1;
          if (skill) {
            const item = add({
              id: entry.id,
              cat: "skill",
              tokens: contentTokens(message.content),
              label: `/${skill}`,
              skill,
            });
            events.push({
              kind: "skill",
              step: steps.length,
              time,
              name: skill,
              tokens: item.tokens,
            });
          } else {
            add({
              id: entry.id,
              cat: "user",
              tokens: contentTokens(message.content),
              label: preview(text) || "(attachment)",
            });
          }
          break;
        }
        case "assistant": {
          steps.push(snapshot(entry.id, time, usageOf(message)));
          pendingAdded = [];
          pendingRemoved = 0;
          if (message.model && message.model !== model) {
            if (model)
              events.push({
                kind: "model",
                step: steps.length - 1,
                time,
                from: model,
                to: message.model,
              });
            model = message.model;
          }
          const blocks = Array.isArray(message.content) ? (message.content as Block[]) : [];
          for (const block of blocks)
            if (block.type === "toolCall" && block.id)
              calls.set(block.id, { name: block.name ?? "?", args: block.arguments });
          const text = firstText(message.content);
          const callNames = blocks.filter((b) => b.type === "toolCall").map((b) => b.name);
          add({
            id: entry.id,
            cat: "assistant",
            tokens: contentTokens(message.content),
            label: preview(text) || (callNames.length ? `→ ${callNames.join(", ")}` : "(thinking)"),
          });
          break;
        }
        case "toolResult": {
          const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
          const name = message.toolName ?? call?.name ?? "?";
          const tokens = contentTokens(message.content);
          const skill =
            name === "read"
              ? skillOfPath((call?.args as { path?: unknown } | undefined)?.path)
              : undefined;
          if (skill) {
            add({
              id: entry.id,
              cat: "skill",
              tokens,
              label: `${skill} (read)`,
              tool: name,
              skill,
            });
            events.push({ kind: "skill", step: steps.length, time, name: skill, tokens });
          } else {
            const args = call ? preview(stringify(call.args)).slice(0, 50) : "";
            add({ id: entry.id, cat: "tool", tokens, label: `${name} ${args}`.trim(), tool: name });
          }
          break;
        }
        case "bashExecution":
          if (!message.excludeFromContext)
            add({
              id: entry.id,
              cat: "user",
              tokens: estimate(`${message.command ?? ""}${message.output ?? ""}`),
              label: `!${message.command ?? ""}`,
            });
          break;
        case "custom":
          add({
            id: entry.id,
            cat: "inject",
            tokens: contentTokens(message.content),
            label: message.customType ?? "custom",
          });
          break;
        case "compactionSummary":
        case "branchSummary":
          add({
            id: entry.id,
            cat: "summary",
            tokens: estimate(message.summary ?? ""),
            label: message.role,
          });
          break;
        default:
          add({
            id: entry.id,
            cat: "inject",
            tokens: contentTokens(message.content),
            label: message.role ?? "message",
          });
      }
    } else if (entry.type === "custom_message") {
      add({
        id: entry.id,
        cat: "inject",
        tokens: contentTokens(entry.content),
        label: entry.customType ?? "custom",
      });
    } else if (entry.type === "compaction") {
      const cut = entry.firstKeptEntryId
        ? (order.get(entry.firstKeptEntryId) ?? 0)
        : (order.get(entry.id) ?? 0);
      const kept = (item: Item) => item.id !== lastCompaction && (order.get(item.id) ?? 0) >= cut;
      const removed = live.filter((item) => !kept(item));
      const removedTokens = removed.reduce((sum, item) => sum + item.tokens, 0);
      live = live.filter(kept);
      pendingAdded = pendingAdded.filter(kept);
      lastCompaction = entry.id;
      const summary = estimate(entry.summary ?? "");
      live.unshift({
        id: entry.id,
        cat: "summary",
        tokens: summary,
        label: "compaction summary",
        step: steps.length,
      });
      pendingAdded.push(live[0]);
      pendingRemoved += removedTokens;
      events.push({
        kind: "compaction",
        step: steps.length,
        time,
        tokensBefore: entry.tokensBefore ?? 0,
        freed: removedTokens - summary,
        removed: removed.length,
      });
    } else if (entry.type === "branch_summary") {
      const item = add({
        id: entry.id,
        cat: "summary",
        tokens: estimate(entry.summary ?? ""),
        label: "branch summary",
      });
      events.push({ kind: "branch", step: steps.length, time, tokens: item.tokens });
    } else if (entry.type === "context_edit" && entry.targetId) {
      const target = live.find((item) => item.id === entry.targetId);
      if (!target) continue;
      const before = target.tokens;
      const after = entry.replacement ? contentTokens(entry.replacement.content) : 0;
      if (entry.replacement) target.tokens = after;
      else live = live.filter((item) => item !== target);
      if (after < before) pendingRemoved += before - after;
      if (after !== before)
        events.push({ kind: "edit", step: steps.length, time, tokens: after - before });
    }
  }

  const liveStep = snapshot("live", Date.now());
  liveStep.index = steps.length;
  return { steps, live: liveStep, events, items: live, tools, skillCatalog, turns: turn };
}

export function byTurn(steps: Step[]): Step[] {
  const out: Step[] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (last && last.turn === step.turn) {
      out[out.length - 1] = {
        ...step,
        added: [...last.added, ...step.added],
        removed: last.removed + step.removed,
      };
    } else out.push(step);
  }
  return out;
}

export function delta(
  current: Composition,
  previous: Composition | undefined,
): Composition | undefined {
  if (!previous) return undefined;
  const out = emptyComposition();
  for (const cat of CATEGORIES) out[cat] = current[cat] - previous[cat];
  return out;
}

export function formatTokens(tokens: number): string {
  const abs = Math.abs(tokens);
  const sign = tokens < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${abs}`;
}

export function signed(tokens: number): string {
  return tokens > 0 ? `+${formatTokens(tokens)}` : tokens < 0 ? formatTokens(tokens) : "±0";
}
