import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createEventBus, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { http as ipc, refused } from "../packages/pi-eventloop/extensions/mgrd.ts";

const binary = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "bg-bash-package-"));
const profile = join(root, "profile");
const installed = join(root, "bg-bash");
const subscriber = join(root, "eventloop");
const owner = "package-smoke";
process.env.PI_CODING_AGENT_DIR = profile;
const call = (method, path, body) =>
  ipc(method, path, AbortSignal.timeout(5000), body && JSON.stringify(body));

async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, "timed out waiting for package smoke test");
    await delay(25);
  }
}

function pack(workspace) {
  const [{ filename }] = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--workspace", `./packages/${workspace}`, "--pack-destination", root, "--json"],
      { encoding: "utf8" },
    ),
  );
  return join(root, filename);
}

async function install(cwd, tarballs) {
  await mkdir(cwd);
  await writeFile(join(cwd, "package.json"), '{"private":true}');
  execFileSync(
    "npm",
    ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", ...tarballs],
    { cwd, stdio: "inherit" },
  );
}

let child, exited, shutdown, stopSubscriber;
try {
  await mkdir(profile);
  const eventloop = pack("pi-eventloop");
  await install(installed, [pack("pi-bg-bash"), eventloop]);
  await install(subscriber, [eventloop]);
  const subscriberBus = createEventBus();
  const subscriberRoot = join(subscriber, "node_modules", "@geminixiang", "pi-eventloop");
  const receiving = await discoverAndLoadExtensions(
    [subscriberRoot],
    subscriber,
    profile,
    subscriberBus,
  );
  assert.deepEqual(receiving.errors, []);
  const consumer = receiving.extensions.find((extension) =>
    extension.handlers.has("agent_settled"),
  );
  assert.ok(consumer, "the installed eventloop must register its lifecycle handlers");
  const events = createEventBus();
  const extensionRoot = join(installed, "node_modules", "@geminixiang", "pi-bg-bash");
  const loaded = await discoverAndLoadExtensions([extensionRoot], installed, profile, events);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find(({ tools }) => tools.has("bash_bg"));
  assert.ok(extension, "the installed tarball must register bash_bg");
  const local = [];
  loaded.runtime.sendMessage = (message, options) => local.push({ message, options });
  const ctx = {
    cwd: installed,
    sessionManager: { getSessionId: () => "package-smoke" },
    isIdle: () => true,
    ui: { setStatus() {}, setWidget() {}, notify() {} },
  };
  const emit = async (type, fields = {}) => {
    for (const handler of extension.handlers.get(type) ?? [])
      await handler({ type, ...fields }, ctx);
  };
  shutdown = () => emit("session_shutdown", { reason: "quit" });
  await emit("session_start");
  events.emit("pi-stuff:role", { role: "manager", name: owner });
  const runJob = (id) =>
    extension.tools
      .get("bash_bg")
      .definition.execute(id, { command: "true", awaited: true }, undefined, undefined, ctx);
  await runJob("fallback");
  await waitFor(() => local.length === 1);
  assert.equal(local[0].options.triggerTurn, true);

  child = spawn(binary, ["serve"], { stdio: ["ignore", "ignore", "inherit"] });
  exited = once(child, "exit");
  await waitFor(async () => {
    try {
      return (await call("GET", "/")).status === 200;
    } catch (error) {
      if (!refused(error) || child.exitCode !== null) throw error;
      return false;
    }
  });
  const subscription = `/subscriptions/${owner}`;
  assert.equal(
    (
      await call("PUT", `${subscription}/rules`, [
        { level: "urgent", filter: { exact: { source: "bg-bash", owner } } },
      ])
    ).status,
    204,
  );
  await runJob("mgrd");
  const pull = await call("GET", `${subscription}/events`);
  assert.equal(pull.status, 200);
  const { events: stored } = JSON.parse(pull.body);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].event.type, "bg-bash.job.finished");
  assert.equal(stored[0].event.owner, owner);
  assert.equal(local.length, 1, "mgrd completion must not also notify the local session");
  const delivered = [];
  receiving.runtime.sendMessage = (message) => delivered.push(message);
  const consumerCtx = { ...ctx, cwd: subscriber, sessionManager: { getBranch: () => [] } };
  const emitConsumer = async (type, fields = {}) => {
    for (const handler of consumer.handlers.get(type) ?? [])
      await handler({ type, ...fields }, consumerCtx);
  };
  stopSubscriber = () => emitConsumer("session_shutdown");
  await emitConsumer("session_start");
  subscriberBus.emit("pi-stuff:role", { role: "manager", name: owner });
  await waitFor(() => delivered.length > 0);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].customType, "manager-urgent");
  assert.match(delivered[0].content, /bg-bash\.job\.finished/);
  console.log(
    "Both installed tarballs loaded; pi-bg-bash fell back locally and pi-eventloop received its mgrd completion",
  );
} finally {
  try {
    await stopSubscriber?.();
    await shutdown?.();
  } finally {
    if (child) {
      child.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
}
