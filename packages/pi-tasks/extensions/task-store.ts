import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export type Attempt = { task_id: number; attempt_id: string };
export type ActiveAttempt = Attempt & { report: string | null };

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
        due TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS task_attempts (
        task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        report TEXT
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS invalidate_task_attempt
      AFTER UPDATE OF status, agent_id, result ON tasks
      WHEN OLD.status IS NOT NEW.status OR OLD.agent_id IS NOT NEW.agent_id
        OR OLD.result IS NOT NEW.result
      BEGIN
        DELETE FROM task_attempts WHERE task_id = NEW.id;
      END;`);
  }

  beginAttempt(task_id: number, previous: string | null): Attempt | undefined {
    const attempt_id = randomUUID();
    const { changes } = this.db
      .prepare(
        `INSERT INTO task_attempts (task_id, attempt_id)
         SELECT id, ? FROM tasks
         WHERE id = ? AND status = 'running'
           AND (SELECT attempt_id FROM task_attempts WHERE task_id = tasks.id) IS ?
         ON CONFLICT (task_id) DO UPDATE SET attempt_id = excluded.attempt_id, report = NULL`,
      )
      .run(attempt_id, task_id, previous);
    if (changes === 1) return { task_id, attempt_id };
  }

  recordAttempt({ task_id, attempt_id }: Attempt, report: string): boolean {
    const { changes } = this.db
      .prepare(
        `UPDATE task_attempts SET report = ?
         WHERE task_id = ? AND attempt_id = ? AND report IS NULL`,
      )
      .run(report, task_id, attempt_id);
    return changes === 1;
  }

  currentAttempt(taskId: number): ActiveAttempt | undefined {
    const row = this.db
      .prepare("SELECT task_id, attempt_id, report FROM task_attempts WHERE task_id = ?")
      .get(taskId);
    if (
      typeof row?.task_id === "number" &&
      typeof row.attempt_id === "string" &&
      (typeof row.report === "string" || row.report === null)
    )
      return { task_id: row.task_id, attempt_id: row.attempt_id, report: row.report };
  }

  acceptAttempt({ task_id, attempt_id }: Attempt): boolean {
    const { changes } = this.db
      .prepare(
        `UPDATE tasks SET result = attempt.report, status = 'review', updated_at = datetime('now')
         FROM task_attempts AS attempt
         WHERE id = ? AND task_id = id AND attempt_id = ? AND report IS NOT NULL`,
      )
      .run(task_id, attempt_id);
    return changes === 1;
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
