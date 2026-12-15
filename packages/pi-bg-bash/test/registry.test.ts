import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("killing a writer before rename preserves the ledger and releases the registry lock", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bg-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./interrupted-writer.ts", import.meta.url));
  const schedule = () => execFileSync(process.execPath, [script, dir], { encoding: "utf8" }).trim();
  assert.equal(schedule(), "bg1");
  const path = join(dir, "jobs.json");
  const before = readFileSync(path);
  const writer = fork(script, [dir, "pause"]);
  t.after(() => writer.kill("SIGKILL"));
  assert.equal((await once(writer, "message"))[0], "before rename");
  const exit = once(writer, "exit");
  writer.kill("SIGKILL");
  await exit;
  assert.deepEqual(readFileSync(path), before);
  assert.equal(schedule(), "bg2");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).jobs.map((j: { id: string }) => j.id), ["bg1", "bg2"]);
});

test("concurrent schedules preserve every accepted id and command on disk", { timeout: 45_000 }, async (t) => {
  for (let round = 0; round < 3; round++) {
    const dir = mkdtempSync(join(tmpdir(), "bg-registry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const workers = Array.from({ length: 6 }, (_, i) => fork(new URL("./registry-worker.ts", import.meta.url), [dir, String(i)]));
    t.after(() => workers.forEach(child => child.kill()));
    await Promise.all(workers.map(child => once(child, "message")));
    const replies = Promise.all(workers.map(child => once(child, "message")));
    workers.forEach(child => child.send("start"));
    const batches: { id: string; command: string }[][] = (await replies).map(([records]) => records);
    const records = batches.flat();
    assert.equal(records.length, 150);
    const distinct = new Map(records.map(({ id, command }) => [id, command]));
    assert.equal(distinct.size, 150);
    const saved = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")).jobs as { id: string; command: string }[];
    assert.equal(saved.length, 150);
    assert.deepEqual(new Map(saved.map(({ id, command }) => [id, command])), distinct);
    const updates = Promise.all(workers.map(child => once(child, "message")));
    workers.forEach(child => child.send("update"));
    for (const [index, [output]] of (await updates).entries()) {
      for (const { id } of batches[index]) assert.ok(output.includes(id + " ["), id);
    }
    const reopened = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
    assert.deepEqual(new Map(reopened.jobs.map((j: { id: string; state: string }) => [j.id, j.state])),
      new Map(batches.flatMap(batch => batch.map(({ id }, i) => [id, i % 2 === 0 ? "killed" : "scheduled"]))));
  }
});
