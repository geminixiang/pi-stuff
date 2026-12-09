import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TaskStore } from "../../packages/pi-tasks/extensions/task-store.ts";

test("only the current recorded attempt can be accepted after restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manager-attempts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tasks.db");
  const tasks = new TaskStore(path);
  const { id } = tasks.add({ title: "Verify handoff", status: "running" });
  const previous = tasks.beginAttempt(id, null);
  assert.equal(previous.task_id, id);
  assert.equal(tasks.beginAttempt(id, null), undefined);
  assert.equal(tasks.recordAttempt(previous, "first result"), "recorded");
  const earlierPending = tasks.pendingAttempt(id);
  const current = tasks.beginAttempt(id, previous.attempt_id);
  assert.equal(current.task_id, id);
  assert.notEqual(current.attempt_id, previous.attempt_id);
  assert.equal(tasks.pendingAttempt(id), undefined);
  assert.equal(tasks.acceptAttempt(earlierPending), false);
  assert.equal(tasks.recordAttempt(previous, "late first result"), "rejected");
  assert.equal(tasks.recordAttempt(current, "replacement result"), "recorded");
  assert.equal(tasks.recordAttempt(current, "replacement result"), "duplicate");
  assert.equal(tasks.recordAttempt(current, "conflicting replacement result"), "rejected");
  tasks.close();

  const manager = new TaskStore(path);
  try {
    const pending = manager.pendingAttempt(id);
    assert.deepEqual(pending, { ...current, report: "replacement result" });
    assert.equal(manager.get(id).status, "running");
    assert.equal(manager.acceptAttempt(pending), true);
    assert.equal(manager.recordAttempt(previous, "late first result"), "rejected");
    assert.equal(manager.acceptAttempt(pending), false);
    assert.equal(manager.pendingAttempt(id), undefined);
    assert.equal(manager.get(id).status, "review");
    assert.equal(manager.get(id).result, "replacement result");
  } finally {
    manager.close();
  }
});
