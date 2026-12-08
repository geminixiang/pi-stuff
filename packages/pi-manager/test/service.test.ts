import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  install,
  restart,
  service,
  stableNode,
  systemHost,
  type Host,
} from "../extensions/service.ts";

function fake(platform: NodeJS.Platform, succeeding: string[] = [], failing: string[] = []) {
  const runs: string[][] = [];
  const written: string[] = [];
  const host: Host = {
    platform,
    home: "/home/someone",
    uid: 501,
    user: "HOST\\someone",
    node: "/usr/bin/node",
    installed: "abc",
    async run(file, args) {
      runs.push([file, ...args]);
      const step = args[0];
      if (
        failing.includes(step) ||
        ((step === "print" || step === "/Query") && !succeeding.includes(step))
      )
        throw new Error(`${file} ${step} failed`);
    },
    async create(file) {
      written.push(file);
      return true;
    },
    remove: async () => {},
  };
  return { host, runs, written };
}

test("macOS installs a KeepAlive LaunchAgent and only bootstraps a job launchd does not know", async () => {
  const loaded = fake("darwin", ["print"]);
  const definition = service(loaded.host, "/pkg/mgrd/src/main.ts");
  assert.ok(definition);
  assert.equal(definition.file, "/home/someone/Library/LaunchAgents/mgrd.plist");
  assert.match(definition.text, /<key>KeepAlive<\/key><true\/>/);
  assert.match(
    definition.text,
    /<string>\/usr\/bin\/node<\/string><string>\/pkg\/mgrd\/src\/main.ts<\/string>/,
  );
  await install(loaded.host, definition);
  assert.deepEqual(loaded.runs, [
    ["launchctl", "print", "gui/501/mgrd"],
    ["launchctl", "kickstart", "gui/501/mgrd"],
  ]);
  const unknown = fake("darwin");
  await install(unknown.host, definition);
  assert.deepEqual(unknown.runs, [
    ["launchctl", "print", "gui/501/mgrd"],
    ["launchctl", "bootstrap", "gui/501", definition.file],
    ["launchctl", "kickstart", "gui/501/mgrd"],
  ]);
});

test("a failing bootstrap is reported with launchctl's own message", async () => {
  const { host } = fake("darwin", [], ["bootstrap"]);
  const definition = service(host);
  assert.ok(definition);
  await assert.rejects(install(host, definition), /launchctl bootstrap failed/);
});

test("Linux uses a systemd user unit that always restarts and escapes % and $", async () => {
  const { host, runs } = fake("linux");
  const definition = service(host, "/pkg/100%/$HOME/main.ts");
  assert.ok(definition);
  assert.equal(definition.file, "/home/someone/.config/systemd/user/mgrd.service");
  assert.match(
    definition.text,
    /^ExecStart="\/usr\/bin\/node" "\/pkg\/100%%\/\$\$HOME\/main.ts"$/m,
  );
  assert.match(definition.text, /^Restart=always$/m);
  await install(host, definition);
  await restart(host, definition);
  assert.deepEqual(runs, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", "mgrd.service"],
    ["systemctl", "--user", "restart", "mgrd.service"],
  ]);
});

test("Windows registers a logon task for the current user, quoted for paths with spaces", async () => {
  const { host, runs } = fake("win32");
  host.node = "C:\\Program Files\\nodejs\\node.exe";
  const definition = service(host, "C:\\pkg\\mgrd\\src\\main.ts");
  assert.ok(definition);
  assert.match(
    definition.text,
    /<LogonTrigger><Enabled>true<\/Enabled><UserId>HOST\\someone<\/UserId><\/LogonTrigger>/,
  );
  assert.match(definition.text, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(definition.text, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(definition.text, /<MultipleInstancesPolicy>StopExisting<\/MultipleInstancesPolicy>/);
  assert.match(
    definition.text,
    /<Command>&quot;C:\\Program Files\\nodejs\\node.exe&quot;<\/Command>/,
  );
  assert.match(definition.text, /<Arguments>&quot;C:\\pkg\\mgrd\\src\\main.ts&quot;<\/Arguments>/);
  await install(host, definition);
  await restart(host, definition);
  assert.deepEqual(runs, [
    ["schtasks", "/Query", "/TN", "mgrd"],
    ["schtasks", "/Create", "/TN", "mgrd", "/XML", definition.file],
    ["schtasks", "/Run", "/TN", "mgrd"],
    ["schtasks", "/Run", "/TN", "mgrd"],
  ]);
});

test("Windows keeps an existing task and reports a failed registration", async () => {
  const existing = fake("win32", ["/Query"]);
  const definition = service(existing.host);
  assert.ok(definition);
  await install(existing.host, definition);
  assert.deepEqual(existing.runs, [
    ["schtasks", "/Query", "/TN", "mgrd"],
    ["schtasks", "/Run", "/TN", "mgrd"],
  ]);
  const denied = fake("win32", [], ["/Create"]);
  await assert.rejects(install(denied.host, definition), /schtasks \/Create failed/);
  assert.equal(denied.runs.length, 2);
});

test("other platforms get no service", () => {
  assert.equal(service(fake("aix").host), undefined);
});

test("the service uses the node on PATH that leads to this executable, not its versioned target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-manager-node-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cellar = join(dir, "Cellar", "node", "26.1.0", "bin");
  const bin = join(dir, "bin");
  mkdirSync(cellar, { recursive: true });
  mkdirSync(bin);
  const real = join(cellar, "node");
  writeFileSync(real, "");
  symlinkSync(real, join(bin, "node"));
  assert.equal(stableNode(real, `${join(dir, "missing")}:${bin}`), join(bin, "node"));
  assert.equal(stableNode(realpathSync(real), join(dir, "missing")), realpathSync(real));
});

test("the system host never overwrites an existing service file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-manager-service-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "nested", "mgrd.service");
  const host = systemHost();
  assert.equal(await host.create(file, "first"), true);
  assert.equal(await host.create(file, "second"), false);
  assert.equal(readFileSync(file, "utf8"), "first");
  await host.remove(file);
  assert.equal(await host.create(file, "third"), true);
});
