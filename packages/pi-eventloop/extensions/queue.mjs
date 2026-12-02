import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function queuePath() {
  return (
    process.env.PI_EVENTLOOP_QUEUE ??
    join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "eventloop.jsonl")
  );
}

function append(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
}

export function enqueue(event, file = queuePath()) {
  if (!event.id || !event.content || !["work", "card", "micro"].includes(event.kind))
    throw new Error("Expected id, kind and content");
  append(file, { event, readyAt: Date.now() });
}

export function ack(ids, file = queuePath()) {
  append(file, { ack: ids });
}

export function defer(ids, readyAt, file = queuePath()) {
  append(file, { defer: ids, readyAt });
}

export function pending(file = queuePath(), now = Infinity) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const events = new Map();
  const done = new Set();
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.ack) {
      for (const id of row.ack) done.add(id);
    } else if (row.defer) {
      for (const id of row.defer) {
        const entry = events.get(id);
        if (!entry || done.has(id)) continue;
        events.delete(id);
        events.set(id, { ...entry, readyAt: row.readyAt });
      }
    } else if (!events.has(row.event.id)) {
      events.set(row.event.id, { event: row.event, readyAt: row.readyAt ?? 0 });
    }
  }
  return [...events.values()]
    .filter(({ event, readyAt }) => !done.has(event.id) && readyAt <= now)
    .sort((a, b) => a.readyAt - b.readyAt)
    .map(({ event }) => event);
}
