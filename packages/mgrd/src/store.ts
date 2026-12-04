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
  `);
  migrate(db);
  const insert = db.prepare(
    "INSERT INTO events (event, received_at) VALUES (?, ?) ON CONFLICT (source, id) DO NOTHING RETURNING seq",
  );
  const after = db.prepare(
    "SELECT seq, event FROM events WHERE seq > (SELECT cursor FROM subscription WHERE name = ?) ORDER BY seq",
  );
  const advance = db.prepare(
    "UPDATE subscription SET cursor = max(cursor, min(?, coalesce((SELECT max(seq) FROM events), cursor))) WHERE name = ?",
  );
  const readRules = db.prepare("SELECT rules FROM subscription WHERE name = ?");
  const record = db.prepare(
    "INSERT INTO classified (subscription, seq, level, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
  );
  const levelOf = db.prepare("SELECT level FROM classified WHERE subscription = ? AND seq = ?");
  const turn = db.prepare("INSERT INTO turns (subscription, at, mode, events) VALUES (?, ?, ?, ?)");
  const writeRules = db.prepare(
    `INSERT INTO subscription VALUES (?, ?, ${newest}) ON CONFLICT (name) DO UPDATE SET rules = excluded.rules`,
  );
  const waiting = new Set<() => void>();
  const rulesOf = (name: string) => {
    const row = readRules.get(name);
    return row && (JSON.parse(row.rules as string) as unknown);
  };
  return {
    db,
    add(event: string, now = Date.now()) {
      const seq = insert.get(event, now)?.seq as number | undefined;
      if (seq !== undefined) for (const wake of waiting) wake();
      return seq;
    },
    pending(name: string, now = Date.now()) {
      const stored = rulesOf(name);
      if (stored === undefined) return;
      const rules = parseRules(stored);
      return (after.all(name) as { seq: number; event: string }[]).map(({ seq, event }) => {
        const value = JSON.parse(event) as Record<string, unknown>;
        record.run(name, seq, classify(rules, value), now);
        return { seq, level: levelOf.get(name, seq)!.level as Level, event: value };
      });
    },
    ack(
      name: string,
      seq: number,
      opened?: { mode: "turn" | "steer"; events: number },
      now = Date.now(),
    ) {
      db.exec("BEGIN");
      try {
        const found = advance.run(seq, name).changes > 0;
        if (found && opened) turn.run(name, now, opened.mode, opened.events);
        db.exec("COMMIT");
        return found;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    rules: rulesOf,
    setRules(name: string, value: unknown) {
      writeRules.run(name, JSON.stringify(parseRules(value)));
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

const newest = "coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)";

const schema = `
  CREATE TABLE subscription (
    name TEXT PRIMARY KEY CHECK (name <> '' AND name NOT GLOB '*[^a-z0-9-]*'),
    rules TEXT NOT NULL CHECK (json_valid(rules)),
    cursor INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE classified (
    subscription TEXT NOT NULL REFERENCES subscription (name),
    seq INTEGER NOT NULL REFERENCES events (seq),
    level TEXT NOT NULL CHECK (level IN ('urgent', 'general', 'low')),
    at INTEGER NOT NULL,
    PRIMARY KEY (subscription, seq)
  ) STRICT;
  CREATE TABLE turns (
    subscription TEXT NOT NULL REFERENCES subscription (name),
    at INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('turn', 'steer')),
    events INTEGER NOT NULL CHECK (events > 0)
  ) STRICT;
  CREATE VIEW daily AS
    SELECT day, subscription, sum(turns) AS turns, sum(steers) AS steers,
      sum(urgent) AS urgent, sum(general) AS general, sum(low) AS low
    FROM (
      SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, subscription,
        sum(mode = 'turn') AS turns, sum(mode = 'steer') AS steers,
        0 AS urgent, 0 AS general, 0 AS low
      FROM turns GROUP BY 1, 2
      UNION ALL
      SELECT date(at / 1000, 'unixepoch', 'localtime'), subscription, 0, 0,
        sum(level = 'urgent'), sum(level = 'general'), sum(level = 'low')
      FROM classified GROUP BY 1, 2
    )
    GROUP BY day, subscription ORDER BY day, subscription;
`;

const previous = ["subscription", "classified", "turns"];

function migrate(db: DatabaseSync) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (version === 0) {
    db.exec("BEGIN");
    try {
      const upgrading = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'subscription'")
        .get();
      if (upgrading) {
        db.exec("DROP VIEW IF EXISTS daily");
        for (const table of previous) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_v0`);
      }
      db.exec(schema);
      if (upgrading) {
        db.exec(`
          INSERT INTO subscription SELECT name, rules, cursor FROM subscription_v0;
          INSERT INTO classified SELECT 'manager', seq, level, at FROM classified_v0;
          INSERT INTO turns SELECT 'manager', at, mode, events FROM turns_v0;
        `);
        for (const table of previous) db.exec(`DROP TABLE ${table}_v0`);
      }
      db.exec("PRAGMA user_version = 1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`INSERT OR IGNORE INTO subscription VALUES ('manager', '[]', ${newest})`);
}

export type Store = ReturnType<typeof openStore>;
