package main

const schema = `
CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      source TEXT GENERATED ALWAYS AS (event ->> '$.source') STORED NOT NULL,
      id TEXT GENERATED ALWAYS AS (event ->> '$.id') STORED NOT NULL,
      received_at INTEGER NOT NULL,
      UNIQUE (source, id),
      CHECK (
        event ->> '$.specversion' = '1.0'
        AND json_type(event, '$.id') = 'text' AND id <> ''
        AND json_type(event, '$.source') = 'text' AND source <> ''
        AND json_type(event, '$.type') = 'text' AND event ->> '$.type' <> ''
        AND (json_type(event, '$.subject') IS NULL OR json_type(event, '$.subject') = 'text')
        AND (json_type(event, '$.datacontenttype') IS NULL OR json_type(event, '$.datacontenttype') = 'text')
        AND (json_type(event, '$.dataschema') IS NULL OR json_type(event, '$.dataschema') = 'text')
        AND (json_type(event, '$.time') IS NULL OR (
          json_type(event, '$.time') = 'text'
          AND event ->> '$.time' GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9][Tt][0-2][0-9]:[0-5][0-9]:[0-6][0-9]*'
          AND (event ->> '$.time' GLOB '*[Zz]' OR event ->> '$.time' GLOB '*[+-][0-2][0-9]:[0-5][0-9]')
          AND length(event ->> '$.time') BETWEEN 20 AND 35
        ))
      )
    ) STRICT;
CREATE TABLE subscription (
    name TEXT PRIMARY KEY CHECK (name <> '' AND name NOT GLOB '*[^a-z0-9-]*'),
    rules TEXT NOT NULL CHECK (json_valid(rules)),
    cursor INTEGER NOT NULL,
    instructions TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(instructions)),
    pi_worker_model TEXT,
    responsibility TEXT NOT NULL DEFAULT ''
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
PRAGMA user_version = 5;
`
