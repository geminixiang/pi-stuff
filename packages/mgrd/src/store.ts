import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
  const insert = db.prepare(
    "INSERT INTO events (event, received_at) VALUES (?, ?) ON CONFLICT (source, id) DO NOTHING RETURNING seq",
  );
  return {
    db,
    add(event: string, now = Date.now()) {
      return insert.get(event, now)?.seq as number | undefined;
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
