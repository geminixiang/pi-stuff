import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBoard } from "../extensions/board.ts";
import { TaskStore } from "../extensions/store.ts";

test("serves live data from more than one task database without writing to them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-task-board-"));
  const left = join(dir, "left", ".pi", "tasks.db");
  const right = join(dir, "right", ".pi", "tasks.db");
  const missing = join(dir, "missing", ".pi", "tasks.db");
  const first = new TaskStore(left);
  const second = new TaskStore(right);
  const board = await openBoard([left, right, left, missing]);
  try {
    first.add({
      title: "Choose <img src=x>",
      status: "needs_input",
      agent_id: "worker A",
      note: "Context & detail",
      source_url: "https://example.com/task",
    });
    second.add({
      title: "External response",
      due: "2026-11-20T08:00Z",
      source_url: "javascript:alert(1)",
    });
    second.add({ title: "Ordinary backlog" });
    second.add({ title: "Finished", status: "done" });
    const before = await readFile(left);
    assert.match(board.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const response = await fetch(board.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const page = await response.text();
    assert.match(page, /Needs your decision \(1\).*Choose &lt;img src=x&gt;/s);
    assert.match(page, /Waiting externally \(1\).*External response/s);
    assert.match(page, /To do \(1\).*Ordinary backlog/s);
    assert.match(page, /Done \(1\).*Finished/s);
    assert.match(page, /worker A/);
    assert.match(page, /Context &amp; detail/);
    assert.match(page, /2026-11-20T08:00Z/);
    assert.match(page, /href="https:\/\/example.com\/task"/);
    assert.doesNotMatch(page, /javascript:/);
    assert.equal((await fetch(board.url, { method: "POST" })).status, 405);
    assert.equal((await fetch(new URL("/other", board.url))).status, 404);
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      request(board.url, { headers: { Host: "example.com" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on("error", reject)
        .end();
    });
    assert.equal(wrongHost, 403);
    assert.deepEqual(await readFile(left), before);
    await assert.rejects(readFile(missing), { code: "ENOENT" });
  } finally {
    board.close();
    first.close();
    second.close();
    await rm(dir, { recursive: true, force: true });
  }
});
