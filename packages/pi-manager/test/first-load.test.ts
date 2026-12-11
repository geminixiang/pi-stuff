import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { download, DownloadUnavailable } from "../extensions/release.ts";
import { terminalEntry } from "../extensions/terminal.ts";

test("a download is usable only after the checkout digest matches", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mgrd-pin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = "candidate";
  const sha = createHash("sha256").update(bytes).digest("hex");
  const request = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
  await download("https://example.invalid/asset", sha, join(dir, "good"));
  assert.equal(await readFile(join(dir, "good"), "utf8"), bytes);
  await assert.rejects(
    download("https://example.invalid/asset", "0".repeat(64), join(dir, "bad")),
    /SHA-256/,
  );
  if (process.platform !== "win32") assert.equal((await stat(join(dir, "bad"))).mode & 0o111, 0);
  request.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  await assert.rejects(
    download("https://example.invalid/asset", sha, join(dir, "absent")),
    DownloadUnavailable,
  );
});

for (const shell of ["/bin/bash", "/bin/zsh", "/usr/bin/fish"])
  test(
    `uses the login PATH from ${shell}, preserving foreign commands and existing links`,
    { skip: !existsSync(shell) || process.platform === "win32" },
    async (t) => {
      const home = await realpath(await mkdtemp(join(tmpdir(), "mgrd-login-")));
      t.after(() => rm(home, { recursive: true, force: true }));
      const env = {
        HOME: home,
        SHELL: shell,
        PI_CODING_AGENT_DIR: join(home, "profile"),
        ZDOTDIR: home,
        XDG_CONFIG_HOME: join(home, ".config"),
      };
      for (const [k, v] of Object.entries(env)) {
        const old = process.env[k];
        process.env[k] = v;
        t.after(() => {
          if (old === undefined) delete process.env[k];
          else process.env[k] = old;
        });
      }
      const dir = join(home, ".local", "bin");
      const file = join(dir, "mgrd");
      const bin = join(env.PI_CODING_AGENT_DIR, "mgrd", "bin", "mgrd");
      await mkdir(join(env.PI_CODING_AGENT_DIR, "mgrd", "bin"), { recursive: true });
      await writeFile(bin, '#!/bin/sh\nprintf "%s\\n" "$1"\n', { mode: 0o700 });
      const config = shell.endsWith("bash")
        ? join(home, ".bash_profile")
        : shell.endsWith("zsh")
          ? join(home, ".zprofile")
          : join(home, ".config", "fish", "config.fish");
      await mkdir(join(home, ".config", "fish"), { recursive: true });
      await writeFile(
        config,
        shell.endsWith("fish")
          ? 'set -gx PATH "$HOME/.local/bin" /usr/bin /bin\n'
          : 'export PATH="$HOME/.local/bin:/usr/bin:/bin"\n',
      );
      assert.deepEqual(await terminalEntry(bin, env.PI_CODING_AGENT_DIR), { entry: file });
      assert.equal(execFileSync(file, ["one argument"], { encoding: "utf8" }), "one argument\n");
      await rm(file);
      await symlink(bin, file);
      assert.deepEqual(await terminalEntry(bin, env.PI_CODING_AGENT_DIR), { entry: file });
      await rm(file);
      await writeFile(file, "foreign", { mode: 0o755 });
      assert.match(
        (await terminalEntry(bin, env.PI_CODING_AGENT_DIR)).warning ?? "",
        /not replacing/i,
      );
      assert.equal(await readFile(file, "utf8"), "foreign");
      await rm(file);
      await writeFile(
        config,
        shell.endsWith("fish") ? "set -gx PATH /bin\n" : "export PATH=/bin\n",
      );
      assert.match(
        (await terminalEntry(bin, env.PI_CODING_AGENT_DIR)).warning ?? "",
        /PATH|fish_add_path/,
      );
      assert.equal(existsSync(file), false);
    },
  );
