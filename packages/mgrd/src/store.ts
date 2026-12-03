import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { classify, parseRules, type Level } from "./subscription.ts";

export const statePath = join(homedir(), ".local", "share", "manager", "state.db");

const text = (path: string) => `json_type(event, '$.${path}') = 'text'`;
const optionalText = (path: string) => `(json_type(event, '$.${path}') IS NULL OR ${text(path)})`;
const time = "event ->> '$.time'";

export function openStore(path = statePath) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      source TEXT GENERATED ALWAYS AS (event ->> '$.source') STORED NOT NULL,
      id TEXT GENERATED ALWAYS AS (event ->> '$.id') STORED NOT NULL,
      received_at INTEGER NOT NULL,
      UNIQUE (source, id),
      CHECK (
        event ->> '$.specversion' = '1.0'
        AND ${text("id")} AND id <> ''
        AND ${text("source")} AND source <> ''
        AND ${text("type")} AND event ->> '$.type' <> ''
        AND ${optionalText("subject")}
        AND ${optionalText("datacontenttype")}
        AND ${optionalText("dataschema")}
        AND (json_type(event, '$.time') IS NULL OR (
          ${text("time")}
          AND ${time} GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9][Tt][0-2][0-9]:[0-5][0-9]:[0-6][0-9]*'
          AND (${time} GLOB '*[Zz]' OR ${time} GLOB '*[+-][0-2][0-9]:[0-5][0-9]')
          AND length(${time}) BETWEEN 20 AND 35
        ))
      )
    ) STRICT;
    CREATE TABLE IF NOT EXISTS subscription (
      name TEXT PRIMARY KEY CHECK (name = 'manager'),
      rules TEXT NOT NULL CHECK (json_valid(rules)),
      cursor INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS classified (
      seq INTEGER PRIMARY KEY REFERENCES events (seq),
      level TEXT NOT NULL CHECK (level IN ('urgent', 'general', 'low')),
      at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS turns (
      at INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('turn', 'steer')),
      events INTEGER NOT NULL CHECK (events > 0)
    ) STRICT;
    CREATE VIEW IF NOT EXISTS daily AS
      SELECT day, sum(turns) AS turns, sum(steers) AS steers,
        sum(urgent) AS urgent, sum(general) AS general, sum(low) AS low
      FROM (
        SELECT date(at / 1000, 'unixepoch', 'localtime') AS day,
          sum(mode = 'turn') AS turns, sum(mode = 'steer') AS steers,
          0 AS urgent, 0 AS general, 0 AS low
        FROM turns GROUP BY day
        UNION ALL
        SELECT date(at / 1000, 'unixepoch', 'localtime'), 0, 0,
          sum(level = 'urgent'), sum(level = 'general'), sum(level = 'low')
        FROM classified GROUP BY 1
      )
      GROUP BY day ORDER BY day;
    INSERT OR IGNORE INTO subscription VALUES (
      'manager', '[]', coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)
    );
  `);
  const insert = db.prepare(
    "INSERT INTO events (event, received_at) VALUES (?, ?) ON CONFLICT (source, id) DO NOTHING RETURNING seq",
  );
  const after = db.prepare(
    "SELECT seq, event FROM events WHERE seq > (SELECT cursor FROM subscription) ORDER BY seq",
  );
  const advance = db.prepare(
    "UPDATE subscription SET cursor = max(cursor, min(?, coalesce((SELECT max(seq) FROM events), cursor)))",
  );
  const readRules = db.prepare("SELECT rules FROM subscription");
  const record = db.prepare(
    "INSERT INTO classified (seq, level, at) VALUES (?, ?, ?) ON CONFLICT (seq) DO NOTHING",
  );
  const levelOf = db.prepare("SELECT level FROM classified WHERE seq = ?");
  const turn = db.prepare("INSERT INTO turns (at, mode, events) VALUES (?, ?, ?)");
  const writeRules = db.prepare("UPDATE subscription SET rules = ?");
  const waiting = new Set<() => void>();
  return {
    db,
    add(event: string, now = Date.now()) {
      const seq = insert.get(event, now)?.seq as number | undefined;
      if (seq !== undefined) for (const wake of waiting) wake();
      return seq;
    },
    pending(now = Date.now()) {
      const rules = parseRules(JSON.parse(readRules.get()!.rules as string));
      return (after.all() as { seq: number; event: string }[]).map(({ seq, event }) => {
        const value = JSON.parse(event) as Record<string, unknown>;
        record.run(seq, classify(rules, value), now);
        return { seq, level: levelOf.get(seq)!.level as Level, event: value };
      });
    },
    ack(seq: number, opened?: { mode: "turn" | "steer"; events: number }, now = Date.now()) {
      db.exec("BEGIN");
      try {
        advance.run(seq);
        if (opened) turn.run(now, opened.mode, opened.events);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    rules() {
      return JSON.parse(readRules.get()!.rules as string) as unknown;
    },
    setRules(value: unknown) {
      writeRules.run(JSON.stringify(parseRules(value)));
    },
    wait(signal: AbortSignal) {
      return new Promise<void>((resolve) => {
        const wake = () => {
          waiting.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        waiting.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
