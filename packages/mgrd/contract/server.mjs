import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function fixture(t) {
  const [command, ...args] = process.argv.slice(2);
  assert.ok(command, "supply a test server command");
  const dir = await mkdtemp(join(tmpdir(), "mgrd-contract-"));
  let stop;
  let url;
  t.after(async () => {
    await stop?.();
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    await stop?.();
    const child = spawn(command, [...args, dir], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        USERPROFILE: dir,
        PI_CODING_AGENT_DIR: dir,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    stop = () => {
      child.kill("SIGKILL");
      return closed;
    };
    const lines = createInterface({ input: child.stdout });
    try {
      const signal = AbortSignal.timeout(5000);
      const [line] = await Promise.race([
        once(lines, "line", { signal }),
        once(child, "exit", { signal }).then(([code]) => {
          throw new Error("test server exited before listening: " + code);
        }),
      ]);
      assert.match(line, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
      url = new URL(line);
      assert.ok(url.port && url.port !== "23380", "expected a private test listener");
    } finally {
      lines.close();
    }
  }
  await start();
  async function request(method, path, status, body, headers = {}) {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    const text = await response.text();
    assert.equal(response.status, status, method + " " + path + ": " + text);
    if (method === "GET" && status === 200) {
      assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/i);
      return JSON.parse(text);
    }
  }
  const send = (method, path, status, value, headers) =>
    request(method, path, status, JSON.stringify(value), headers);
  return {
    restart: start,
    get url() {
      return url;
    },
    request,
    send,
    get: (path, status = 200) => request("GET", path, status),
    put: (path, value, status = 204, headers) => send("PUT", path, status, value, headers),
    post: (value, status = 201) =>
      send("POST", "/events", status, value, { "Content-Type": "application/cloudevents+json" }),
  };
}
