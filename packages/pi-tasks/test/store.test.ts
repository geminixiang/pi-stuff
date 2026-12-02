import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { formatTask } from "../extensions/index.ts";
import { dbPath, taskDbPath, TaskStore } from "../extensions/store.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-tasks-"));

test("add, update and list tasks", () => {
  const store = new TaskStore(join(tmp(), "tasks.db"));
  const task = store.add({ title: "Fix", source_url: "https://github.com/o/r/issues/1" });
  assert.equal(task.status, "todo");
  store.update(task.id, { status: "running", agent_id: "a1" });
  store.add({ title: "Old", status: "done" });
  assert.deepEqual(
    store.list().map((t) => [t.title, t.status, t.agent_id]),
    [["Fix", "running", "a1"]],
  );
  assert.equal(store.list("all").length, 2);
  assert.equal(store.list("done")[0].title, "Old");
  assert.match(formatTask(store.get(task.id)), /#1 \[running\] Fix\n  source: .*\n  agent: a1/);
  store.close();
});

test("rejects unknown ids and statuses", () => {
  const store = new TaskStore(join(tmp(), "tasks.db"));
  assert.throws(() => store.update(9, { note: "x" }), /not found/);
  const { id } = store.add({ title: "t" });
  assert.throws(() => store.update(id, { status: "bogus" as never }), /Unknown status/);
  store.close();
});

test("projectRoot returns a non-Git cwd without writing to stderr", (t) => {
  const cwd = tmp();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const storeUrl = new URL("../extensions/store.ts", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--disable-warning=ExperimentalWarning",
      "--eval",
      "const { projectRoot } = await import(process.argv[1]); process.stdout.write(projectRoot(process.argv[2]));",
      storeUrl,
      cwd,
    ],
    { encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, cwd);
  assert.equal(result.stderr, "");
});

test("same project shares its agent-local database without touching the repo", (t) => {
  const repo = tmp();
  const agent = tmp();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agent, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const sub = join(repo, "a");
  execFileSync("mkdir", [sub]);
  const path = dbPath(sub);
  assert.equal(path, dbPath(repo));
  assert.equal(dirname(path), join(agent, "tasks"));
  const store = new TaskStore(path);
  store.add({ title: "x" });
  store.close();
  assert.ok(existsSync(path));
  assert.equal(
    execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim(),
    "",
  );
});

test("imports each project's task database once, including rows still in its WAL", (t) => {
  const root = tmp();
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  });
  for (const title of ["one", "two"]) {
    const project = join(root, title);
    const source = join(project, ".pi", "tasks.db");
    const legacy = new TaskStore(source);
    try {
      legacy.add({ title });
      assert.ok(existsSync(source + "-wal"));
      const destination = taskDbPath(project);
      legacy.add({ title: "not reimported" });
      assert.equal(taskDbPath(project), destination);
      assert.equal(
        JSON.parse(readFileSync(destination + ".migration.json", "utf8")).source,
        source,
      );
      const current = new TaskStore(destination);
      try {
        assert.equal(current.get(1).title, title);
        assert.throws(() => current.get(2));
      } finally {
        current.close();
      }
    } finally {
      legacy.close();
    }
  }
});

test("one running task per agent and attention list", () => {
  const store = new TaskStore(join(tmp(), "tasks.db"));
  const a = store.add({ title: "A", status: "running", agent_id: "3" });
  const b = store.add({ title: "B", status: "running", agent_id: "3" });
  const parked = store.handOff(b);
  assert.deepEqual(
    parked.map((t) => [t.id, t.status]),
    [[a.id, "todo"]],
  );
  assert.match(store.get(a.id).note ?? "", /moved to #2/);
  assert.deepEqual(store.handOff(store.add({ title: "C", status: "running" })), []);
  store.update(a.id, { due: "2000-01-01T00:00Z" });
  const { stale, due } = store.attention();
  assert.deepEqual(stale, []);
  assert.deepEqual(
    due.map((t) => t.id),
    [a.id],
  );
  store.close();
});
