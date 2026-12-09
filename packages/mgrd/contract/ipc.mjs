import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { http as ipc, refused } from "../../pi-eventloop/extensions/mgrd.ts";

const root = await mkdtemp(join(tmpdir(), "mgrd-client-"));
const profile = join(root, "Test Profile");
const alias = join(root, "alias");
const call = (method, path, body) =>
  ipc(method, path, AbortSignal.timeout(3000), body && JSON.stringify(body));
const get = (path) =>
  spawnSync(process.argv[2], ["get", path], { encoding: "utf8", timeout: 15000 });
let child, stopped;
try {
  process.env.HOME = process.env.USERPROFILE = root;
  await mkdir(profile);
  await symlink(profile, alias, process.platform === "win32" ? "junction" : "dir");
  process.env.PI_CODING_AGENT_DIR = profile;
  await assert.rejects(call("GET", "/"), refused);
  child = spawn(process.argv[2], ["serve"], { stdio: ["ignore", "ignore", "inherit"] });
  stopped = once(child, "exit");
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      assert.equal((await call("GET", "/")).status, 200);
      break;
    } catch (error) {
      if (!refused(error) || child.exitCode !== null || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
  for (const dir of [
    "file://remote.invalid/share/profile",
    "file:////remote.invalid/share/profile",
  ]) {
    process.env.PI_CODING_AGENT_DIR = dir;
    await assert.rejects(call("GET", "/"), /invalid local file URL/);
    const label = spawnSync(process.argv[2], ["service-name"], { encoding: "utf8" });
    assert.equal(label.status, 1);
    assert.match(label.stderr, /invalid local file URL/);
  }
  process.env.PI_CODING_AGENT_DIR = profile;
  if (process.platform === "win32") {
    const key = join(profile, "mgrd", "pipe.pem");
    await rename(key, key + ".held");
    try {
      await assert.rejects(call("GET", "/"), refused);
    } finally {
      await rename(key + ".held", key);
    }
  }
  process.env.PI_CODING_AGENT_DIR = "~/alias";
  const sub = "/subscriptions/ipc";
  assert.equal(
    (await call("PUT", sub + "/rules", [{ level: "low", filter: { exact: { source: "ipc" } } }]))
      .status,
    204,
  );
  process.env.PI_CODING_AGENT_DIR =
    process.platform === "win32" ? join(root, "TEST PROFILE") : pathToFileURL(profile).href;
  assert.equal(
    (await call("POST", "/events", { specversion: "1.0", id: "one", source: "ipc", type: "test" }))
      .status,
    201,
  );
  process.env.PI_CODING_AGENT_DIR = pathToFileURL(profile).href;
  const snapshot = get("/subscriptions");
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.deepEqual(
    JSON.parse(snapshot.stdout),
    JSON.parse((await call("GET", "/subscriptions")).body),
  );
  assert.equal(JSON.parse(snapshot.stdout)[0].backlog, 1);
  const again = get("/subscriptions");
  assert.equal(again.stdout, snapshot.stdout);
  assert.equal(get("/missing").status, 1);
  const batch = await call("GET", sub + "/events");
  assert.equal(batch.status, 200);
  const [{ seq, event }] = JSON.parse(batch.body).events;
  assert.equal(event.id, "one");
  assert.equal((await call("POST", sub + "/ack", { seq })).status, 204);
  assert.equal(JSON.parse(get("/subscriptions").stdout)[0].cursor, seq);
  process.env.PI_CODING_AGENT_DIR = join(root, "missing-profile");
  assert.equal(get("/").status, 1);
  assert.equal(existsSync(process.env.PI_CODING_AGENT_DIR), false);
  process.env.PI_CODING_AGENT_DIR = root;
  await assert.rejects(call("GET", "/"), refused);
} finally {
  child?.kill();
  await stopped;
  await rm(root, { recursive: true, force: true });
}
