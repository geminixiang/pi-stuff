import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export * from "./task-store.ts";

/** Git toplevel of cwd, or cwd itself outside a repository. */
export function projectRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}

export function taskDbPath(cwd: string): string {
  const root = projectRoot(cwd);
  const key = createHash("sha256").update(root).digest("hex");
  return join(getAgentDir(), "tasks", key + ".db");
}

export function dbPath(cwd: string): string {
  const path = taskDbPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}
