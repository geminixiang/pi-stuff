import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const statePath = join(homedir(), ".local", "share", "manager", "state.db");

export type CloudEvent = {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time?: string;
  subject?: string;
  [attribute: string]: unknown;
};

export function openStore(path = statePath) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      id TEXT NOT NULL,
      event TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      ready_at INTEGER NOT NULL,
      UNIQUE (source, id)
    );
  `);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO events (source, id, event, received_at, ready_at) VALUES (?, ?, ?, ?, ?)",
  );
  return {
    db,
    add(event: CloudEvent, now = Date.now()) {
      const due = event.time === undefined ? now : Math.max(now, Date.parse(event.time));
      const { changes } = insert.run(event.source, event.id, JSON.stringify(event), now, due);
      return changes === 1;
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
