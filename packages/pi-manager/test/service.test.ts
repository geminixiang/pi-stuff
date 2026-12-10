import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { install, prepareService, service, systemHost, type Host } from "../extensions/service.ts";

const label = "mgrd-" + "b".repeat(32);
function fake(platform: NodeJS.Platform) {
  const calls: string[][] = [];
  const host: Host = {
    platform,
    home: "/home/test",
    uid: 501,
    user: "example",
    async run(file, args) {
      calls.push([file, ...args]);
      if (args[0] === "print" || args[0] === "/Query") throw Error("not installed");
      return "";
    },
    async create() {},
  };
  return { host, calls };
}
for (const platform of ["darwin", "linux", "win32"] as const)
  test(platform + " supervises the profile selected by mgrd service-name", async () => {
    const { host, calls } = fake(platform);
    const profile = "/tmp/test profile '100% $a'";
    const file = join(profile, "mgrd", "bin", "mgrd");
    const svc = service(host, file, profile, label)!;
    assert.ok(svc.file.includes(label));
    await install(host, svc);
    if (platform === "darwin") {
      assert.match(svc.text, /<string>serve<\/string>/);
      assert.match(svc.text, /<key>KeepAlive<\/key><true\/>/);
      assert.ok(svc.text.includes(profile));
      assert.deepEqual(
        calls.map((x) => x[1]),
        ["print", "bootstrap", "kickstart"],
      );
    }
    if (platform === "linux") {
      assert.ok(svc.text.includes("Restart=always"));
      assert.ok(svc.text.includes("100%% $$a"));
      assert.ok(svc.text.includes("PI_CODING_AGENT_DIR="));
      assert.deepEqual(calls.at(-1), [
        "systemctl",
        "--user",
        "enable",
        "--now",
        label + ".service",
      ]);
    }
    if (platform === "win32") {
      const encoded = svc.text.match(/-EncodedCommand ([^<]+)/)![1];
      const script = Buffer.from(encoded, "base64").toString("utf16le");
      assert.ok(script.includes("$env:PI_CODING_AGENT_DIR"));
      assert.ok(script.includes("''100% $a''"));
      assert.ok(script.includes("while ($true)"));
      assert.ok(script.includes(" serve;"));
      assert.deepEqual(
        calls.map((x) => x[1]),
        ["/Query", "/Create", "/Run"],
      );
    }
  });
test("concurrent refreshes publish one build and reuse its source stamp", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-refresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "mgrd", "bin", "mgrd");
  await mkdir(join(dir, "mgrd", "bin"), { recursive: true });
  await writeFile(bin, "old");
  await writeFile(`${bin}.source-sha256`, "stale");
  const { host } = fake("linux");
  let builds = 0;
  host.run = async (file, args) => {
    assert.equal(file, "go");
    builds++;
    const output = args[args.indexOf("-o") + 1];
    assert.notEqual(output, bin);
    assert.equal(await readFile(bin, "utf8"), "old");
    await writeFile(output, "new");
    return "";
  };
  assert.deepEqual(
    await Promise.all([prepareService(host, dir, true), prepareService(host, dir, true)]),
    [{ behind: undefined }, { behind: undefined }],
  );
  assert.equal(builds, 1);
  assert.equal(await readFile(bin, "utf8"), "new");
  assert.match(await readFile(`${bin}.source-sha256`, "utf8"), /^[a-f0-9]{64}$/);
  assert.deepEqual((await readdir(join(dir, "mgrd", "bin"))).sort(), [
    "mgrd",
    "mgrd.source-sha256",
  ]);
  await writeFile(`${bin}.source-sha256`, "stale");
  host.run = async () => {
    throw Object.assign(Error("missing go"), { code: "ENOENT", path: "go" });
  };
  assert.match((await prepareService(host, dir, true)).behind ?? "", /Install the Go toolchain/);
  assert.equal(await readFile(bin, "utf8"), "new");
  assert.equal(await readFile(`${bin}.source-sha256`, "utf8"), "stale");
});

test(
  "a subsequent pane reclaims a build lock after SIGKILL",
  { skip: process.platform === "win32", timeout: 10_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mgrd-dead-lock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const serviceModule = new URL("../extensions/service.ts", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { prepareService } from ${JSON.stringify(serviceModule)};
    await prepareService({ platform: 'linux', async run() {
      console.log('holding');
      await new Promise(() => setInterval(() => {}, 1000));
    } }, process.argv[1], true);
  `,
        dir,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    const exit = once(child, "exit");
    assert.equal(
      await Promise.race([
        once(child.stdout!, "data").then(([data]) => String(data).trim()),
        exit.then(() => "exited"),
      ]),
      "holding",
    );
    const bin = join(dir, "mgrd", "bin", "mgrd");
    assert.match(await readFile(`${bin}.lock`, "utf8"), new RegExp(`\\n${child.pid}\\n$`));
    child.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
    const { host } = fake("linux");
    host.run = async (_file, args) => {
      await writeFile(args[args.indexOf("-o") + 1], "new");
      return "";
    };
    assert.deepEqual(await prepareService(host, dir, true), { behind: undefined });
    assert.equal(await readFile(bin, "utf8"), "new");
    assert.deepEqual((await readdir(join(dir, "mgrd", "bin"))).sort(), [
      "mgrd",
      "mgrd.source-sha256",
    ]);
  },
);

test("a lock timeout without an executable cannot start the service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-no-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "mgrd", "bin", "mgrd");
  const lock = `${bin}.lock`;
  const holder = `${hostname()}\n${process.pid}\n`;
  await mkdir(join(dir, "mgrd", "bin"), { recursive: true });
  await writeFile(lock, holder);
  let now = Date.now();
  t.mock.method(Date, "now", () => (now += 311_000));
  const { host, calls } = fake("linux");
  await assert.rejects(
    prepareService(host, dir),
    (error: Error) =>
      error.message.includes(lock) && error.message.includes(`holder PID: ${process.pid}`),
  );
  assert.deepEqual(calls, []);
  assert.equal(await readFile(lock, "utf8"), holder);
});

test("a missing executable is built and its source stamp is reused", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-build-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let builds = 0;
  let present = false;
  const { host } = fake("linux");
  host.run = async (file, args) => {
    if (file === "go") {
      assert.ok(args.includes("build"));
      builds++;
      await writeFile(args[args.indexOf("-o") + 1], "executable");
      present = true;
      return "";
    }
    assert.deepEqual(args, ["service-name"]);
    if (!present) throw Object.assign(Error("missing"), { code: "ENOENT" });
    return label + "\n";
  };
  for (let i = 0; i < 2; i++) {
    const s = await prepareService(host, dir);
    assert.ok(s.definition?.file.includes(label));
  }
  assert.equal(builds, 1);
});
test("failed registration preserves the original error when the same service is still missing", async () => {
  const { host } = fake("darwin");
  const failure = Error("bootstrap failed");
  const calls: string[][] = [];
  host.run = async (_file, args) => {
    calls.push(args);
    if (args[0] === "bootstrap") throw failure;
    throw Error("unknown service");
  };
  await assert.rejects(
    install(host, service(host, "/mgrd", "/profile", label)!),
    (error) => error === failure,
  );
  assert.deepEqual(
    calls.map((args) => args[0]),
    ["print", "bootstrap", "print"],
  );
  assert.deepEqual(calls[0], calls[2]);
});

test("keep an existing service definition", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "svc");
  const host = systemHost();
  await host.create(file, "first");
  await host.create(file, "other");
  assert.equal(await readFile(file, "utf8"), "first");
});
