import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const unix =
  '#!/bin/sh\np=${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}\ncase "$p" in "~") p=$HOME;; "~/"*) p=$HOME/${p#??};; esac\nexec "$p/mgrd/bin/mgrd" "$@"\n';
const windows =
  '@echo off\r\nsetlocal DisableDelayedExpansion\r\nif defined PI_CODING_AGENT_DIR (\r\n  "%PI_CODING_AGENT_DIR%\\mgrd\\bin\\mgrd.exe" %*\r\n) else (\r\n  "%USERPROFILE%\\.pi\\agent\\mgrd\\bin\\mgrd.exe" %*\r\n)\r\nexit /b %errorlevel%\r\n';
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function loginPath() {
  const home = homedir();
  if (process.platform === "win32") {
    const shell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const { stdout } = await run(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Environment]::ExpandEnvironmentVariables([Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User'))",
      ],
      { timeout: 5000 },
    );
    return { path: stdout.trim(), command: "", fish: false };
  }
  const shell = process.env.SHELL || userInfo().shell || "/bin/sh";
  if (!isAbsolute(shell)) throw Error("Invalid login shell");
  const fish = basename(shell) === "fish";
  const query = fish
    ? `printf '\\000%s\\000' (string join : $PATH); type -p mgrd`
    : `printf '\\000%s\\000' "$PATH"; command -v mgrd`;
  const { stdout } = await run(shell, ["-lic", query + "; exit 0"], {
    env: { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PWD: home },
    cwd: home,
    timeout: 5000,
  });
  const [, path, cmd] = stdout.split("\0");
  if (!path || cmd === undefined) throw Error("Cannot read the login shell PATH");
  return { path, command: cmd.trim().split("\n")[0], fish };
}

export async function terminalEntry(bin: string, profile: string) {
  const win = process.platform === "win32";
  const home = await realpath(homedir());
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const fallback = (fish = false) =>
    `Use ${bin}. To add its directory to PATH: ` +
    (win
      ? `$env:Path = '${dirname(bin).replaceAll("'", "''")};' + $env:Path`
      : fish
        ? `fish_add_path ${quote(dirname(bin))}`
        : `export PATH=${quote(dirname(bin))}:"$PATH"`);
  const login = await loginPath().catch(() => undefined);
  if (!login) return { warning: fallback(basename(process.env.SHELL || "") === "fish") };
  const script = win ? windows : unix;
  const direct =
    /^file:/i.test(process.env.PI_CODING_AGENT_DIR ?? "") ||
    (win && process.env.PI_CODING_AGENT_DIR?.startsWith("~"));
  const accepted = async (file: string) => {
    if ((await realpath(file).catch(() => undefined)) === bin) return true;
    const info = await stat(file).catch(() => undefined);
    return (
      !direct &&
      info?.isFile() &&
      info.size === Buffer.byteLength(script) &&
      (await readFile(file, "utf8")) === script
    );
  };
  if (login.command)
    return isAbsolute(login.command) && (await accepted(login.command))
      ? { entry: login.command }
      : {
          warning: `The login shell already resolves mgrd to ${login.command}; not replacing it. ${fallback(login.fish)}`,
        };
  const dirs = [...new Set(login.path.split(delimiter).filter(isAbsolute))];
  for (const dir of dirs)
    for (const name of win ? ["mgrd.com", "mgrd.exe", "mgrd.bat", "mgrd.cmd"] : ["mgrd"]) {
      const file = join(dir, name);
      if (
        await lstat(file).catch((err) => {
          if (!missing(err)) throw err;
        })
      )
        return (await accepted(file))
          ? { entry: file }
          : { warning: `Not replacing ${file}. ${fallback(login.fish)}` };
    }
  const candidates = [
    join(profile, "bin"),
    join(home, ".local", "bin"),
    join(home, "bin"),
    join(home, ".bin"),
    join(home, "local", "bin"),
  ];
  for (const loginDir of dirs) {
    const dir = candidates.find(
      (candidate) =>
        candidate === loginDir || join(homedir(), relative(home, candidate)) === loginDir,
    );
    if (!dir) continue;
    try {
      const rel = relative(home, resolve(dir));
      if (!rel || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
      let parent = home;
      for (const part of rel.split(sep)) {
        parent = join(parent, part);
        await mkdir(parent, { mode: 0o700 }).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        });
        const info = await lstat(parent);
        if (!info.isDirectory() || (!win && (info.uid !== process.getuid!() || info.mode & 0o022)))
          throw Error("Unsafe bin directory");
      }
      await access(dir, constants.W_OK);
      const entry = join(dir, win ? (direct ? "mgrd.exe" : "mgrd.cmd") : "mgrd");
      if (direct) await symlink(bin, entry, "file");
      else await writeFile(entry, script, { flag: "wx", mode: 0o755 });
      return { entry };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") break;
    }
  }
  return { warning: fallback(login.fish) };
}
