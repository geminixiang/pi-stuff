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
  assert.ok(tasks.recordAttempt(previous, "first result"));
  const earlierPending = tasks.currentAttempt(id);
  const current = tasks.beginAttempt(id, previous.attempt_id);
  assert.equal(current.task_id, id);
  assert.notEqual(current.attempt_id, previous.attempt_id);
  assert.deepEqual(tasks.currentAttempt(id), { ...current, report: null });
  assert.equal(tasks.acceptAttempt(earlierPending), false);
  assert.equal(tasks.recordAttempt(previous, "late first result"), false);
  assert.ok(tasks.recordAttempt(current, "replacement result"));
  assert.equal(tasks.recordAttempt(current, "replacement result"), false);
  assert.equal(tasks.recordAttempt(current, "conflicting replacement result"), false);
  tasks.close();

  const manager = new TaskStore(path);
  try {
    const pending = manager.currentAttempt(id);
    assert.deepEqual(pending, { ...current, report: "replacement result" });
    assert.equal(manager.get(id).status, "running");
    assert.equal(manager.acceptAttempt(pending), true);
    assert.equal(manager.recordAttempt(previous, "late first result"), false);
    assert.equal(manager.acceptAttempt(pending), false);
    assert.equal(manager.currentAttempt(id), undefined);
    assert.equal(manager.get(id).status, "review");
    assert.equal(manager.get(id).result, "replacement result");
  } finally {
    manager.close();
  }
});

test("reassignment, parking, and manual results invalidate reports from another connection", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manager-attempts-"));
  const path = join(dir, "tasks.db");
  const owner = new TaskStore(path);
  const other = new TaskStore(path);
  t.after(() => {
    other.close();
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = owner.add({ title: "Verify stale writes", status: "running", agent_id: "first" });
  const original = owner.beginAttempt(id, null);
  assert.ok(owner.recordAttempt(original, "first report"));
  const pending = owner.currentAttempt(id);
  other.update(id, { note: "unrelated metadata" });
  assert.deepEqual(owner.currentAttempt(id), pending);

  other.update(id, { agent_id: "second" });
  assert.equal(owner.acceptAttempt(pending), false);
  assert.equal(owner.recordAttempt(original, "late report"), false);
  const reassigned = other.beginAttempt(id, null);
  const fromColdConnection = owner.currentAttempt(id);
  assert.deepEqual(fromColdConnection, { ...reassigned, report: null });
  assert.equal(owner.acceptAttempt(fromColdConnection), false);
  assert.equal(owner.beginAttempt(id, original.attempt_id), undefined);
  other.update(id, { status: "todo" });
  other.update(id, { status: "running" });
  assert.equal(owner.currentAttempt(id), undefined);
  assert.equal(owner.recordAttempt(reassigned, "report after reopening"), false);

  const reopened = other.beginAttempt(id, null);
  assert.ok(owner.recordAttempt(reopened, "pending report"));
  other.update(id, { result: "manual override" });
  assert.equal(owner.acceptAttempt(reopened), false);
  assert.equal(owner.get(id).result, "manual override");
});
