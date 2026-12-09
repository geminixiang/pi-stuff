import { checkDepth, ValidationError } from "./validation.ts";

export const levels = ["urgent", "general", "low"] as const;
export type Level = (typeof levels)[number];
export type Filter =
  | { exact: Record<string, unknown> }
  | { prefix: Record<string, string> }
  | { all: Filter[] }
  | { any: Filter[] }
  | { not: Filter };
export type Rule = { level: Level; filter: Filter };

const attribute = /^[a-z0-9]+$/;

export function isLevel(value: unknown): value is Level {
  return levels.some((level) => level === value);
}

function parseFilter(value: unknown): Filter {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ValidationError("a filter must be an object");
  const entries: [string, unknown][] = Object.entries(value);
  if (entries.length !== 1) throw new ValidationError("a filter must have exactly one dialect");
  const [dialect, body] = entries[0];
  if (dialect === "not") return { not: parseFilter(body) };
  if (dialect === "all" || dialect === "any") {
    if (!Array.isArray(body) || !body.length)
      throw new ValidationError(`${dialect} needs a non-empty list`);
    const children = body.map(parseFilter);
    return dialect === "all" ? { all: children } : { any: children };
  }
  if (dialect !== "exact" && dialect !== "prefix")
    throw new ValidationError(`unsupported dialect ${dialect}`);
  if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.keys(body).length)
    throw new ValidationError(`${dialect} needs attributes`);
  const attributes: [string, unknown][] = Object.entries(body);
  for (const [name] of attributes) {
    if (!attribute.test(name))
      throw new ValidationError(`attribute ${name} must use lowercase letters and digits`);
  }
  if (dialect === "exact") {
    for (const [, expected] of attributes) {
      if (
        expected !== null &&
        typeof expected !== "string" &&
        typeof expected !== "boolean" &&
        !Number.isFinite(expected)
      )
        throw new ValidationError("exact requires scalar values");
    }
    return { exact: Object.fromEntries(attributes) };
  }
  return {
    prefix: Object.fromEntries(
      attributes.map(([name, expected]) => {
        if (typeof expected !== "string")
          throw new ValidationError(`prefix ${name} must be a string`);
        return [name, expected];
      }),
    ),
  };
}

export function parseRules(value: unknown): Rule[] {
  if (!Array.isArray(value)) throw new ValidationError("rules must be a list");
  checkDepth(value);
  return value.map((rule: unknown) => {
    if (!rule || typeof rule !== "object" || !("level" in rule) || !isLevel(rule.level))
      throw new ValidationError(`level must be one of ${levels.join(", ")}`);
    return { level: rule.level, filter: parseFilter("filter" in rule ? rule.filter : undefined) };
  });
}

export function matches(filter: Filter, event: Record<string, unknown>): boolean {
  if ("not" in filter) return !matches(filter.not, event);
  if ("all" in filter) return filter.all.every((each) => matches(each, event));
  if ("any" in filter) return filter.any.some((each) => matches(each, event));
  if ("exact" in filter)
    return Object.entries(filter.exact).every(([name, expected]) => event[name] === expected);
  return Object.entries(filter.prefix).every(([name, expected]) => {
    const actual = event[name];
    return typeof actual === "string" && actual.startsWith(expected);
  });
}

export function renameOwner(filter: Filter, from: string, to: string): Filter {
  if ("not" in filter) return { not: renameOwner(filter.not, from, to) };
  if ("all" in filter) return { all: filter.all.map((each) => renameOwner(each, from, to)) };
  if ("any" in filter) return { any: filter.any.map((each) => renameOwner(each, from, to)) };
  if ("exact" in filter && filter.exact.owner === from)
    return { exact: { ...filter.exact, owner: to } };
  return filter;
}

export function classify(rules: Rule[], event: Record<string, unknown>): Level | undefined {
  return rules.find(({ filter }) => matches(filter, event))?.level;
}

export type Instructions = Partial<Record<Level, string>>;

export function parseInstructions(value: unknown): Instructions {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ValidationError("instructions must be an object");
  const entries: [string, unknown][] = Object.entries(value);
  const parsed: Instructions = {};
  for (const [level, text] of entries) {
    if (!isLevel(level)) throw new ValidationError(`level must be one of ${levels.join(", ")}`);
    if (typeof text !== "string" || !text.trim())
      throw new ValidationError(`${level} must be non-empty text`);
    parsed[level] = text;
  }
  return parsed;
}
