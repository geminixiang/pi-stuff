import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
test("a missing executable is built; a supplied executable needs no Go", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-build-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let builds = 0;
  let present = false;
  const { host } = fake("linux");
  host.run = async (file, args) => {
    if (file === "go") {
      assert.ok(args.includes("build"));
      builds++;
      present = true;
      return "";
    }
    assert.deepEqual(args, ["service-name"]);
    if (!present) throw Object.assign(Error("missing"), { code: "ENOENT" });
    return label + "\n";
  };
  for (let i = 0; i < 2; i++) {
    const s = await prepareService(host, dir);
    assert.ok(s.file.includes(label));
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
