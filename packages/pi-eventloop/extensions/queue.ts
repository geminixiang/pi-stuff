import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type QueuedEvent = {
  id: string;
  kind: "work";
  content: string;
  source?: string;
  type?: string;
  time?: string;
  ref?: Record<string, string>;
};
type Entry = { event: QueuedEvent; readyAt: number };

export function queuePath() {
  return join(
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
    "eventloop.jsonl",
  );
}

function append(file: string, record: object) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
}

export function enqueue(event: QueuedEvent, file = queuePath()) {
  if (!event.id || !event.content || event.kind !== "work")
    throw new Error("Expected id, kind and content");
  append(file, { event, readyAt: Date.now() });
}

export function ack(ids: string[], file = queuePath()) {
  append(file, { ack: ids });
}

export function defer(ids: string[], readyAt: number, file = queuePath()) {
  append(file, { defer: ids, readyAt });
}

export const backoff = { initialMs: 1000, multiplier: 2, maximumMs: 60_000 };
export const failureLimit = 5;

export function retryDelay(failures: number) {
  return Math.min(backoff.initialMs * backoff.multiplier ** (failures - 1), backoff.maximumMs);
}

export function fail(ids: string[], now = Date.now(), file = queuePath()) {
  const { events, done, failures } = read(file);
  const retried: string[] = [];
  const blocked: string[] = [];
  for (const id of ids) {
    if (!events.has(id) || done.has(id)) continue;
    const count = (failures.get(id) ?? 0) + 1;
    if (count >= failureLimit) blocked.push(id);
    else {
      append(file, { defer: [id], readyAt: now + retryDelay(count), failed: true });
      retried.push(id);
    }
  }
  if (blocked.length) {
    append(file, { block: blocked, failures: failureLimit });
    for (const id of blocked)
      enqueue(
        {
          id: `blocked:${id}`,
          kind: "work",
          source: "eventloop",
          content: `Event ${id} was delivered ${failureLimit} times without acknowledgement, so redelivery stopped. Inspect it once, decide whether it needs a person, then acknowledge this event. Original content: ${JSON.stringify(events.get(id)!.event.content)}`,
        },
        file,
      );
  }
  return { retried, blocked };
}

function read(file: string) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") text = "";
    else throw error;
  }
  const events = new Map<string, Entry>();
  const done = new Set<string>();
  const failures = new Map<string, number>();
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.ack) {
      for (const id of row.ack) done.add(id);
    } else if (row.block) {
      for (const id of row.block) done.add(id);
    } else if (row.defer) {
      for (const id of row.defer) {
        const entry = events.get(id);
        if (!entry || done.has(id)) continue;
        events.delete(id);
        events.set(id, { ...entry, readyAt: row.readyAt });
        if (row.failed) failures.set(id, (failures.get(id) ?? 0) + 1);
      }
    } else if (!events.has(row.event.id)) {
      events.set(row.event.id, { event: row.event, readyAt: row.readyAt ?? 0 });
    }
  }
  return { events, done, failures };
}

export function latest(prefix: string, file = queuePath()) {
  let found: string | undefined;
  for (const id of read(file).events.keys()) if (id.startsWith(prefix)) found = id;
  return found;
}

export function pending(file = queuePath(), now = Infinity) {
  const { events, done } = read(file);
  return [...events.values()]
    .filter(({ event, readyAt }) => !done.has(event.id) && readyAt <= now)
    .sort((a, b) => a.readyAt - b.readyAt)
    .map(({ event }) => event);
}
