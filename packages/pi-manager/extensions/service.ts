import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export type Host = {
  platform: NodeJS.Platform;
  run(file: string, args: string[]): Promise<string>;
};
const source = fileURLToPath(new URL("../../mgrd/go", import.meta.url));

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

function removeOwnedLock(path: string, owner: { dev: number; ino: number }) {
  try {
    const current = lstatSync(path);
    if (current.dev === owner.dev && current.ino === owner.ino) unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function reclaimLock(path: string, machine: string) {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    const [host, pid] = readFileSync(fd, "utf8").trimEnd().split("\n");
    if (!/^\d+$/.test(pid ?? "")) {
      if (!file.size && Date.now() - file.mtimeMs > 310_000) removeOwnedLock(path, file);
      return;
    }
    if (host !== machine) return pid;
    const owner = Number(pid);
    if (!Number.isSafeInteger(owner) || owner <= 0 || owner > 0x7fffffff) return;
    try {
      process.kill(owner, 0);
    } catch (error) {
      if (hasCode(error, "ESRCH")) {
        removeOwnedLock(path, file);
        return;
      }
      if (!hasCode(error, "EPERM")) throw error;
    }
    return pid;
  } finally {
    closeSync(fd);
  }
}

async function buildLock(path: string) {
  const machine = hostname();
  const end = Date.now() + 310_000;
  while (true) {
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const pid = reclaimLock(path, machine);
      if (Date.now() >= end)
        return `Timed out waiting for the mgrd build lock at ${path} (holder PID: ${pid ?? "unknown"}).`;
      await delay(100);
      continue;
    }
    const stat = fstatSync(fd);
    try {
      writeFileSync(fd, `${machine}\n${process.pid}\n`);
    } catch (error) {
      removeOwnedLock(path, stat);
      throw error;
    } finally {
      closeSync(fd);
    }
    return () => removeOwnedLock(path, stat);
  }
}

export async function sourceHash(dir = source) {
  const hash = createHash("sha256");
  async function visit(relative: string) {
    const entries = await readdir(join(dir, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !entry.name.startsWith(".")) await visit(path);
      if (
        entry.isFile() &&
        ((entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) ||
          entry.name === "go.mod" ||
          entry.name === "go.sum")
      ) {
        const content = await readFile(join(dir, path));
        hash.update(JSON.stringify([path, content.length])).update(content);
      }
    }
  }
  await visit("");
  return hash.digest("hex");
}

export async function prepareService(host: Host, profile: string, running = false) {
  if (!["win32", "darwin", "linux"].includes(host.platform))
    throw Error("Cannot install mgrd on " + host.platform);
  const bin = join(profile, "mgrd", "bin", host.platform === "win32" ? "mgrd.exe" : "mgrd");
  await mkdir(dirname(bin), { recursive: true, mode: 0o700 });
  const lock = await buildLock(`${bin}.lock`);
  let behind: string | undefined;
  function prepared(behind: string | undefined) {
    return running ? { behind } : { behind, binary: bin };
  }
  try {
    const exists = await stat(bin).then(
      (file) => file.isFile(),
      (error: unknown) => {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      },
    );
    if (typeof lock === "string") {
      if (!exists) throw Error(lock);
      return prepared(lock);
    }
    const stamp = `${bin}.source-sha256`;
    const previous = await readFile(stamp, "utf8").catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    const current = await sourceHash();
    if (!exists || previous !== current) {
      const temporary = `${bin}.${randomUUID()}.tmp`;
      const temporaryStamp = `${temporary}.sha256`;
      const backup = `${temporary}.previous`;
      let preserveBackup = false;
      let usable = exists;
      try {
        await host.run("go", ["-C", source, "build", "-trimpath", "-o", temporary, "."]);
        if ((await sourceHash()) !== current) throw Error("mgrd source changed during the build");
        await writeFile(temporaryStamp, current, { flag: "wx", mode: 0o600 });
        if (exists) await link(bin, backup);
        await rename(temporary, bin);
        usable = true;
        try {
          await rename(temporaryStamp, stamp);
        } catch (error) {
          if (exists) {
            preserveBackup = true;
            await rename(backup, bin);
            preserveBackup = false;
          }
          throw error;
        }
      } catch (error) {
        const reason =
          hasCode(error, "ENOENT") &&
          error instanceof Error &&
          "path" in error &&
          error.path === "go"
            ? "Install the Go toolchain specified in go.mod."
            : String(error);
        if (preserveBackup)
          throw Error(`Could not restore the previous mgrd executable; it is saved at ${backup}`, {
            cause: error,
          });
        if (!usable)
          throw Error(
            `mgrd has not started. Install the Go toolchain specified in go.mod or place a trusted executable at ${bin}. ${reason}`,
          );
        behind = reason;
      } finally {
        await Promise.all(
          [temporary, temporaryStamp, ...(!preserveBackup ? [backup] : [])].map((path) =>
            rm(path, { force: true }),
          ),
        );
      }
    }
    return prepared(behind);
  } finally {
    if (typeof lock === "function") lock();
  }
}
export function systemHost(): Host {
  return {
    platform: process.platform,
    async run(file, args) {
      return (
        await promisify(execFile)(file, args, {
          timeout: file === "go" ? 300000 : args[0] === "service" ? 60000 : 30000,
          windowsHide: true,
        })
      ).stdout;
    },
  };
}
