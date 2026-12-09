import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { openStore } from "../src/store.ts";

const binary = process.argv[2];
export async function until(check, timeout = 6000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const val = check();
    if (val) return val;
    if (Date.now() > deadline) throw Error("timed out: " + check.toString());
    await delay(timeout > 6000 ? 100 : 10);
  }
}
export async function fixture(t) {
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "run in a network-isolated container");
  assert.deepEqual(
    readFileSync("/usr/bin/security"),
    readFileSync(new URL("security", import.meta.url)),
  );
  const home = mkdtempSync(join(tmpdir(), "bridges-")),
    profile = join(home, "profile"),
    bin = join(home, "bin");
  mkdirSync(bin);
  mkdirSync(profile);
  symlinkSync(process.execPath, join(bin, "node"));
  copyFileSync(new URL("gh.cjs", import.meta.url), join(bin, "gh"));
  chmodSync(join(bin, "gh"), 0o700);
  writeFileSync(join(bin, "calls"), "");
  writeFileSync(join(bin, "requests"), "");
  const state = binary ? join(profile, "mgrd") : join(home, ".local", "share", "manager");
  mkdirSync(state, { recursive: true });
  const checkpoint = join(state, "github-bridge-checkpoint");
  const store = openStore(":memory:");
  const events = () =>
    store.db
      .prepare("select event from events order by seq")
      .all()
      .map((r) => JSON.parse(r.event));
  let reject = 0;
  let beforeReply;
  const ingress = createServer(async (req, res) => {
    assert.equal(req.url, "/events");
    assert.equal(req.method, "POST");
    assert.match(req.headers["content-type"], /^application\/cloudevents\+json/);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const status = typeof reject === "function" ? reject(JSON.parse(raw)) : reject;
    if (status) {
      res.writeHead(status).end();
      return;
    }
    const seq = store.add(raw);
    if (beforeReply) await beforeReply(JSON.parse(raw));
    res.writeHead(seq === undefined ? 200 : 201).end();
  });
  const runtime = join("/tmp", `mgrd-${process.getuid()}`);
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const socket = join(
    runtime,
    "mgrd-" + createHash("sha256").update(profile).digest("hex").slice(0, 32) + ".sock",
  );
  if (binary) ingress.listen(socket);
  else ingress.listen(23380, "127.0.0.1");
  await once(ingress, "listening");
  const beeper = {
    accountStatus: "connected",
    rooms: new Map([["room/1", { title: "General", network: "Slack", type: "group" }]]),
    lookups: [],
    ws: null,
    sub: null,
  };
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture-token");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/accounts")
      res.end(
        JSON.stringify([
          { accountID: "account", status: beeper.accountStatus, user: { id: "Self" } },
        ]),
      );
    else {
      const [, key] = /^\/v1\/chats\/([^/]+)$/.exec(req.url);
      const id = decodeURIComponent(key);
      assert.ok(beeper.rooms.has(id));
      beeper.lookups.push(id);
      res.end(JSON.stringify(beeper.rooms.get(id)));
    }
  });
  const ws = new WebSocketServer({ server: upstream, path: "/v1/ws" });
  ws.on("connection", (peer, req) => {
    assert.equal(req.headers.authorization, "Bearer fixture-token");
    beeper.ws = peer;
    peer.on("message", (frame) => {
      beeper.sub = JSON.parse(frame);
      peer.send(JSON.stringify({ type: "subscriptions.updated" }));
    });
    peer.send(JSON.stringify({ type: "ready" }));
  });
  upstream.listen(23373, "127.0.0.1");
  await once(upstream, "listening");
  const children = new Set();
  t.after(async () => {
    await Promise.all(
      [...children].map((c) => {
        const closed = once(c, "close");
        c.kill("SIGKILL");
        return closed;
      }),
    );
    for (const p of ws.clients) p.terminate();
    ws.close();
    await Promise.all(
      [ingress, upstream].map(
        (s) =>
          new Promise((r) => {
            s.close(r);
            s.closeAllConnections();
          }),
      ),
    );
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  function start(name) {
    const args = binary
      ? [name]
      : [fileURLToPath(new URL("../../" + name + "/src/main.ts", import.meta.url))];
    const child = spawn(binary || process.execPath, args, {
      env: { HOME: home, USER: "fixture", PATH: bin, PI_CODING_AGENT_DIR: profile },
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.add(child);
    let log = "";
    child.stderr.on("data", (v) => (log += v));
    const closed = once(child, "close").then(([code]) => {
      children.delete(child);
      return code;
    });
    return {
      pid: child.pid,
      async failed(timeout = 6000) {
        assert.equal(
          await Promise.race([
            closed,
            delay(timeout, undefined, { ref: false }).then(() => {
              throw Error("no failure: " + log);
            }),
          ]),
          1,
          log,
        );
        return log;
      },
      async stop() {
        child.kill("SIGTERM");
        await closed;
      },
    };
  }
  return {
    home,
    state,
    checkpoint,
    events,
    beeper,
    start,
    token: () => writeFileSync(join(home, "token"), "fixture-token\n"),
    reject: (code) => (reject = code),
    beforeReply: (fn) => (beforeReply = fn),
    requests: () =>
      readFileSync(join(bin, "requests"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    routes: (routes) => {
      writeFileSync(join(bin, "routes.tmp"), JSON.stringify(routes));
      renameSync(join(bin, "routes.tmp"), join(bin, "routes.json"));
    },
    calls: () => readFileSync(join(bin, "calls"), "utf8").trim().split("\n"),
    checkpointValue: () => (existsSync(checkpoint) ? readFileSync(checkpoint, "utf8") : undefined),
  };
}
export async function measure(name, pid, work) {
  const rss = () => Number(/^VmRSS:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]);
  await delay(150);
  const idle = rss();
  let peak = idle;
  const timer = setInterval(() => (peak = Math.max(peak, rss())), 20);
  try {
    await work();
    peak = Math.max(peak, rss());
    console.log(`RSS ${binary ? "Go" : "TS"} ${name} idle=${idle} load=${peak} KiB`);
  } finally {
    clearInterval(timer);
  }
}
