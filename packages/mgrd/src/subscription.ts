export const levels = ["urgent", "general", "low"] as const;
export type Level = (typeof levels)[number];
export type Filter =
  | { exact: Record<string, unknown> }
  | { prefix: Record<string, string> }
  | { all: Filter[] }
  | { any: Filter[] };
export type Rule = { level: Level; filter: Filter };

const attribute = /^[a-z0-9]+$/;

function parseFilter(value: unknown): Filter {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("a filter must be an object");
  const entries = Object.entries(value);
  if (entries.length !== 1) throw new Error("a filter must have exactly one dialect");
  const [dialect, body] = entries[0];
  if (dialect === "all" || dialect === "any") {
    if (!Array.isArray(body) || !body.length) throw new Error(`${dialect} needs a non-empty list`);
    return { [dialect]: body.map(parseFilter) } as Filter;
  }
  if (dialect !== "exact" && dialect !== "prefix")
    throw new Error(`unsupported dialect ${dialect}`);
  if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.keys(body).length)
    throw new Error(`${dialect} needs attributes`);
  for (const [name, expected] of Object.entries(body)) {
    if (!attribute.test(name))
      throw new Error(`attribute ${name} must use lowercase letters and digits`);
    if (dialect === "prefix" && typeof expected !== "string")
      throw new Error(`prefix ${name} must be a string`);
  }
  return { [dialect]: body } as Filter;
}

export function parseRules(value: unknown): Rule[] {
  if (!Array.isArray(value)) throw new Error("rules must be a list");
  return value.map((rule) => {
    const { level, filter } = (rule ?? {}) as { level?: unknown; filter?: unknown };
    if (!levels.includes(level as Level))
      throw new Error(`level must be one of ${levels.join(", ")}`);
    return { level: level as Level, filter: parseFilter(filter) };
  });
}

export function matches(filter: Filter, event: Record<string, unknown>): boolean {
  if ("all" in filter) return filter.all.every((each) => matches(each, event));
  if ("any" in filter) return filter.any.some((each) => matches(each, event));
  if ("exact" in filter)
    return Object.entries(filter.exact).every(([name, expected]) => event[name] === expected);
  return Object.entries(filter.prefix).every(([name, expected]) => {
    const actual = event[name];
    return typeof actual === "string" && actual.startsWith(expected);
  });
}

export function classify(rules: Rule[], event: Record<string, unknown>): Level {
  return rules.find(({ filter }) => matches(filter, event))?.level ?? "general";
}
