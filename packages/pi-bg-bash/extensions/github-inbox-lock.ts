import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

async function removeOwner(dir: string, owner: string) {
  await unlink(join(dir, owner)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST")
      throw error;
  });
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ESRCH")
      return false;
    return true;
  }
}

export async function lockGitHubInbox(seen: string, sessionId: string) {
  await mkdir(dirname(seen), { recursive: true });
  const canonical = await realpath(seen).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return join(await realpath(dirname(seen)), basename(seen));
  });
  const lock = `${canonical}.lock`;
  const stage = await mkdtemp(`${lock}-`);
  const owner = `${process.pid}-${randomUUID()}`;
  try {
    await writeFile(join(stage, owner), JSON.stringify({ pid: process.pid, sessionId }), {
      mode: 0o600,
    });
    while (true) {
      try {
        await rename(stage, lock);
        return () => removeOwner(lock, owner);
      } catch (error) {
        if (
          !error ||
          typeof error !== "object" ||
          !("code" in error) ||
          (error.code !== "EEXIST" && error.code !== "ENOTEMPTY")
        )
          throw error;
      }
      const owners = await readdir(lock).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of owners) {
        const pid = Number(/^([1-9]\d*)-[0-9a-f-]+$/.exec(entry)?.[1]);
        if (!Number.isInteger(pid) || pid > 2_147_483_647 || processIsAlive(pid)) return undefined;
        await removeOwner(lock, entry);
      }
    }
  } finally {
    await removeOwner(stage, owner);
  }
}
