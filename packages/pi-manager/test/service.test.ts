import assert from "node:assert/strict";
import { test } from "node:test";
import { install, restart, service, stale, type Host } from "../extensions/service.ts";

function fake(platform: NodeJS.Platform, exists = false, failing: string[] = []) {
  const runs: string[][] = [];
  const written: string[] = [];
  const host: Host = {
    platform,
    home: "/home/someone",
    uid: 501,
    node: "/usr/bin/node",
    async run(file, args) {
      runs.push([file, ...args]);
      if (failing.includes(args[0])) throw new Error(`${file} ${args[0]} failed`);
    },
    async create(file) {
      written.push(file);
      return !exists;
    },
    modified: async () => Date.parse("2026-12-08T00:00:00Z"),
  };
  return { host, runs, written };
}

test("macOS installs a KeepAlive LaunchAgent and tolerates an already loaded job", async () => {
  const { host, runs, written } = fake("darwin", true, ["bootstrap"]);
  const definition = service(host, "/pkg/mgrd/src/main.ts");
  assert.ok(definition);
  assert.equal(definition.file, "/home/someone/Library/LaunchAgents/mgrd.plist");
  assert.match(definition.text, /<key>KeepAlive<\/key><true\/>/);
  assert.match(
    definition.text,
    /<string>\/usr\/bin\/node<\/string><string>\/pkg\/mgrd\/src\/main.ts<\/string>/,
  );
  assert.equal(await install(host, definition), false);
  assert.deepEqual(written, [definition.file]);
  assert.deepEqual(runs, [
    ["launchctl", "bootstrap", "gui/501", definition.file],
    ["launchctl", "kickstart", "gui/501/mgrd"],
  ]);
});

test("a failing start command that must succeed is reported", async () => {
  const { host } = fake("darwin", false, ["kickstart"]);
  const definition = service(host);
  assert.ok(definition);
  await assert.rejects(install(host, definition), /kickstart failed/);
});

test("Linux uses a systemd user unit that always restarts", async () => {
  const { host, runs } = fake("linux");
  const definition = service(host, "/pkg/mgrd/src/main.ts");
  assert.ok(definition);
  assert.equal(definition.file, "/home/someone/.config/systemd/user/mgrd.service");
  assert.match(definition.text, /^ExecStart="\/usr\/bin\/node" "\/pkg\/mgrd\/src\/main.ts"$/m);
  assert.match(definition.text, /^Restart=always$/m);
  assert.equal(await install(host, definition), true);
  await restart(host, definition);
  assert.deepEqual(runs, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", "mgrd.service"],
    ["systemctl", "--user", "restart", "mgrd.service"],
  ]);
});

test("Windows registers a logon task that restarts on failure", async () => {
  const { host, runs } = fake("win32", false, ["/End"]);
  const definition = service(host, "C:\\pkg\\mgrd\\src\\main.ts");
  assert.ok(definition);
  assert.match(definition.text, /<LogonTrigger>/);
  assert.match(definition.text, /<RestartOnFailure>/);
  await restart(host, definition);
  assert.deepEqual(runs, [
    ["schtasks", "/End", "/TN", "mgrd"],
    ["schtasks", "/Run", "/TN", "mgrd"],
  ]);
});

test("other platforms get no service", () => {
  assert.equal(service(fake("aix").host), undefined);
});

test("mgrd is stale when its source changed after it started", async () => {
  const { host } = fake("linux");
  assert.equal(await stale(host, { started: "2026-12-07T00:00:00Z", source: "/pkg" }), true);
  assert.equal(await stale(host, { started: "2026-12-09T00:00:00Z", source: "/pkg" }), false);
});
