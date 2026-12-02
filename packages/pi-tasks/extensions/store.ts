import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateState } from "../../pi-state/migrate.ts";

export const STATUSES = ["todo", "running", "needs_input", "review", "done", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

export interface Task {
  id: number;
  title: string;
  source_url: string | null;
  plan: string | null;
  status: Status;
  agent_id: string | null;
  result: string | null;
  note: string | null;
  due: string | null;
  created_at: string;
  updated_at: string;
}

export const FIELDS = [
  "title",
  "source_url",
  "plan",
  "status",
  "agent_id",
  "result",
  "note",
  "due",
] as const;
export type Fields = Partial<Pick<Task, (typeof FIELDS)[number]>>;

/** Git toplevel of cwd, or cwd itself outside a repository. */
export function projectRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}

export function taskDbPath(cwd: string): string {
  const root = projectRoot(cwd);
  const key = createHash("sha256").update(root).digest("hex");
  return migrateState(
    join(root, ".pi", "tasks.db"),
    join(getAgentDir(), "tasks", key + ".db"),
    (source, destination) => {
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        db.prepare("VACUUM INTO ?").run(destination);
      } finally {
        db.close();
      }
    },
  );
}

export function dbPath(cwd: string): string {
  const path = taskDbPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

export class TaskStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        source_url TEXT,
        plan TEXT,
        status TEXT NOT NULL DEFAULT 'todo',
        agent_id TEXT,
        result TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );`);
    const columns = this.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "due"))
      this.db.exec("ALTER TABLE tasks ADD COLUMN due TEXT");
  }

  add(fields: Fields & { title: string }): Task {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO tasks (title) VALUES (?)")
      .run(fields.title);
    return this.update(Number(lastInsertRowid), fields);
  }

  update(id: number, fields: Fields): Task {
    if (fields.status && !STATUSES.includes(fields.status)) {
      throw new Error(`Unknown status ${fields.status}; use ${STATUSES.join(", ")}`);
    }
    const keys = FIELDS.filter((key) => fields[key] !== undefined);
    if (keys.length > 0) {
      const sets = keys.map((key) => `${key} = ?`).join(", ");
      const values = keys.map((key) => fields[key] as string | null);
      const { changes } = this.db
        .prepare(`UPDATE tasks SET ${sets}, updated_at = datetime('now') WHERE id = ?`)
        .run(...values, id);
      if (changes === 0) throw new Error(`Task ${id} not found`);
    }
    return this.get(id);
  }

  /** Demote other running tasks on the same agent to todo; one agent, one running task. */
  handOff(task: Task): Task[] {
    if (task.status !== "running" || !task.agent_id) return [];
    const others = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'running' AND agent_id = ? AND id != ?")
      .all(task.agent_id, task.id) as unknown as Task[];
    return others.map((other) =>
      this.update(other.id, {
        status: "todo",
        note: [
          other.note,
          `agent ${task.agent_id} moved to #${task.id}; parked until re-dispatched`,
        ]
          .filter(Boolean)
          .join("\n"),
      }),
    );
  }

  /** Running tasks untouched for `staleHours`, and open tasks whose due time has passed. */
  attention(staleHours = 24): { stale: Task[]; due: Task[] } {
    const stale = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status = 'running' AND updated_at < datetime('now', ?) ORDER BY updated_at",
      )
      .all(`-${staleHours} hours`) as unknown as Task[];
    const due = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status NOT IN ('done','cancelled') AND due IS NOT NULL AND datetime(due) <= datetime('now') ORDER BY due",
      )
      .all() as unknown as Task[];
    return { stale, due };
  }

  get(id: number): Task {
    const task = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    if (!task) throw new Error(`Task ${id} not found`);
    return task as unknown as Task;
  }

  /** Open tasks by default (everything not done or cancelled). */
  list(status?: Status | "all"): Task[] {
    const rows =
      status === "all"
        ? this.db.prepare("SELECT * FROM tasks ORDER BY id").all()
        : status
          ? this.db.prepare("SELECT * FROM tasks WHERE status = ? ORDER BY id").all(status)
          : this.db
              .prepare("SELECT * FROM tasks WHERE status NOT IN ('done','cancelled') ORDER BY id")
              .all();
    return rows as unknown as Task[];
  }

  close(): void {
    this.db.close();
  }
}
