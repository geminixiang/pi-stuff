import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { codeIdentity } from "../src/code.ts";
import { createIngress } from "../src/ingress.ts";
import { openStore } from "../src/store.ts";

const store = openStore(":memory:");
store.setRules("manager", [{ level: "general", filter: { prefix: { source: "" } } }]);
const server = createIngress(store);
let url = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
});
after(() => {
  server.close();
  store.close();
});

const event = {
  specversion: "1.0",
  id: "n1",
  source: "github",
  type: "com.github.notification.mention",
  subject: "owner/repo#1",
  data: { title: "hi" },
};

const post = (body: unknown, type = "application/cloudevents+json") =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const rows = () =>
  store.db.prepare("SELECT seq, source, id, event FROM events ORDER BY seq").all() as {
    seq: number;
    source: string;
    id: string;
    event: string;
  }[];

test("sequence numbers are never reused", async () => {
  assert.equal((await post(event)).status, 201);
  const last = rows().at(-1)!.seq;
  store.db.exec(`DELETE FROM events WHERE seq = ${last}`);
  assert.equal((await post({ ...event, id: "after-delete" })).status, 201);
  assert.equal(rows().at(-1)!.seq, last + 1);
});

test("SQLite failures return 500 rather than validation errors", async () => {
  store.db.exec("PRAGMA query_only = ON");
  try {
    assert.equal((await post({ ...event, id: "write-failure" })).status, 500);
    const response = await fetch(new URL("/subscriptions/manager/rules", url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "[]",
    });
    assert.equal(response.status, 500);
  } finally {
    store.db.exec("PRAGMA query_only = OFF");
  }
  assert.equal((await post({ ...event, id: "write-restored" })).status, 201);
});

test("a malformed stored rule fails the request without stopping ingress", async () => {
  store.db.exec("UPDATE subscription SET rules = '{}' WHERE name = 'manager'");
  try {
    const rules = await fetch(new URL("/subscriptions/manager/rules", url));
    assert.equal(rules.status, 200);
    assert.deepEqual(await rules.json(), {});
    const response = await fetch(new URL("/subscriptions/manager/events", url));
    assert.equal(response.status, 500);
  } finally {
    store.setRules("manager", [{ level: "general", filter: { prefix: { source: "" } } }]);
  }
  assert.equal((await post({ ...event, id: "after-rule-error" })).status, 201);
  const recovered = await fetch(new URL("/subscriptions/manager/events", url));
  assert.equal(recovered.status, 200);
  await recovered.json();
});

test("GET / reports the code identity of this TS daemon", async () => {
  const response = await fetch(new URL("/", url));
  assert.equal(response.status, 200);
  const { code } = (await response.json()) as { code: string };
  assert.equal(code, codeIdentity());
});

test("the code identity changes with the content, not the modification time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mgrd-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "main.ts"), "one");
  writeFileSync(join(dir, "notes.txt"), "ignored");
  const before = codeIdentity(dir);
  utimesSync(join(dir, "main.ts"), new Date(), new Date(Date.now() + 60_000));
  writeFileSync(join(dir, "notes.txt"), "changed");
  assert.equal(codeIdentity(dir), before);
  writeFileSync(join(dir, "main.ts"), "two");
  assert.notEqual(codeIdentity(dir), before);
});
