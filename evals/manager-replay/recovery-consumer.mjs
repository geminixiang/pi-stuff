import assert from "node:assert/strict";
import { subscribe } from "../../packages/pi-eventloop/extensions/mgrd.ts";
import { TaskStore } from "../../packages/pi-tasks/extensions/task-store.ts";

const [base, crashAt, taskDatabase, identity] = process.argv.slice(2);
const crash = () => process.kill(process.pid, "SIGKILL");

await subscribe(
  new AbortController().signal,
  "manager",
  async (events) => {
    if (taskDatabase) {
      const tasks = new TaskStore(taskDatabase);
      try {
        const [{ event }] = events;
        assert.equal(tasks.recordAttempt(JSON.parse(identity), JSON.stringify(event)), "recorded");
      } finally {
        tasks.close();
      }
    }
    if (crashAt === "handoff") crash();
    return { mode: "turn", events: events.length };
  },
  () => {},
  async (method, path, signal, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      signal,
      body,
      headers: body && { "Content-Type": "application/json" },
    });
    if (path.endsWith("/ack") && response.status === 204 && crashAt === "ack") crash();
    return { status: response.status, body: await response.text() };
  },
);
