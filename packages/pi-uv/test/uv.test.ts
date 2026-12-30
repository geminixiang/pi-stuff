import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const shims = new URL("../intercepted-commands/", import.meta.url).pathname;

for (const command of ["pip", "pip3", "poetry"]) {
  test(`${command} is blocked and points to uv`, () => {
    const result = spawnSync(`${shims}${command}`, ["install", "x"], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /uv /);
  });
}
