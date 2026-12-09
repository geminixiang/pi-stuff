import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createIngress } from "../../packages/mgrd/src/ingress.ts";
import { openStore } from "../../packages/mgrd/src/store.ts";
import { TaskStore } from "../../packages/pi-tasks/extensions/task-store.ts";

const run = promisify(execFile);
const consumer = fileURLToPath(new URL("./recovery-consumer.mjs", import.meta.url));
const subscription = "/subscriptions/manager";
const completion = {
  specversion: "1.0",
  source: "worker",
  id: "worker-turn-1",
  type: "worker.done",
  subject: "worker/manager/1",
  owner: "manager",
  data: { content: "Worker 1: turn ended (outcome unverified)" },
};

async function request(base, path, method, status, body, contentType = "application/json") {
  const response = await fetch(`${base}${path}`, {
    method,
    signal: AbortSignal.timeout(3000),
    headers: body && { "Content-Type": contentType },
    body: body && JSON.stringify(body),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return status === 200 ? response.json() : undefined;
}

async function withIngress(database, action) {
  const store = openStore(database);
  const server = createIngress(store);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return await action(`http://127.0.0.1:${server.address().port}`);
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    store.close();
  }
}

function post(base, event) {
  return request(base, "/events", "POST", 201, event, "application/cloudevents+json");
}

for (const { name, crashAt, saveToTask, redelivered } of [
  {
    name: "before ack, a replacement can pull the completion again",
    crashAt: "handoff",
    saveToTask: false,
    redelivered: true,
  },
  {
    name: "after ack, a replacement cannot recover the completion from the subscription",
    crashAt: "ack",
    saveToTask: false,
    redelivered: false,
  },
  {
    name: "after ack, the task record preserves the unreviewed completion across consumers",
    crashAt: "ack",
    saveToTask: true,
    redelivered: false,
  },
]) {
  test(name, { skip: process.platform === "win32" && "requires POSIX SIGKILL" }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "manager-recovery-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const database = join(dir, "state.db");
    const taskDatabase = join(dir, "tasks.db");
    const tasks = new TaskStore(taskDatabase);
    const { id } = tasks.add({ title: "Verify worker result", status: "running", agent_id: "1" });
    const attempt = tasks.beginAttempt(id, null);
    assert.ok(attempt);
    tasks.close();
    await withIngress(database, async (base) => {
      await request(base, `${subscription}/rules`, "PUT", 204, [
        { level: "urgent", filter: { exact: { source: "worker", owner: "manager" } } },
      ]);
      await post(base, completion);
      await assert.rejects(
        run(
          process.execPath,
          [consumer, base, crashAt, ...(saveToTask ? [taskDatabase, JSON.stringify(attempt)] : [])],
          { timeout: 5000 },
        ),
        { signal: "SIGKILL" },
      );
    });
    await withIngress(database, async (base) => {
      const next = { ...completion, id: "worker-turn-2" };
      await post(base, next);
      const { events } = await request(base, `${subscription}/events`, "GET", 200);
      assert.deepEqual(
        events.map(({ event }) => event),
        redelivered ? [completion, next] : [next],
      );
    });
    const replacement = new TaskStore(taskDatabase);
    try {
      assert.equal(replacement.get(id).status, "running");
      assert.equal(replacement.get(id).result, null);
      const pending = replacement.currentAttempt(id);
      if (saveToTask) {
        assert.deepEqual(pending, { ...attempt, report: JSON.stringify(completion) });
        assert.ok(replacement.acceptAttempt(pending));
        assert.equal(replacement.get(id).status, "review");
      } else {
        assert.deepEqual(pending, { ...attempt, report: null });
      }
    } finally {
      replacement.close();
    }
  });
}

test("retry after an effect succeeds but the task update is lost", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manager-effect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, "tasks.db");
  const tasks = new TaskStore(database);
  const { id } = tasks.add({
    title: "Verify worker result",
    status: "running",
    result: JSON.stringify(completion),
  });
  const attempt = (task, text) => {
    const { source, id: eventId } = JSON.parse(task.result);
    const effect = join(dir, `${source}-${eventId}`);
    try {
      writeFileSync(effect, text, { flag: "wx" });
      return "created";
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      assert.equal(readFileSync(effect, "utf8"), "verified");
      return "already applied";
    }
  };
  try {
    assert.equal(attempt(tasks.get(id), "verified"), "created");
  } finally {
    tasks.close();
  }
  const replacement = new TaskStore(database);
  try {
    assert.equal(replacement.get(id).status, "running");
    assert.equal(attempt(replacement.get(id), "duplicate"), "already applied");
    assert.equal(replacement.update(id, { status: "review" }).status, "review");
  } finally {
    replacement.close();
  }
});
