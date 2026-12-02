import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

function exists(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function migrateState(
  source: string,
  destination: string,
  snapshot: (source: string, destination: string) => void = copyFileSync,
) {
  if (exists(destination) || !exists(source)) return destination;
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".migration-"));
  try {
    const staged = join(staging, "state");
    snapshot(source, staged);
    chmodSync(staged, 0o600);
    try {
      linkSync(staged, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return destination;
      throw error;
    }
    const audit = join(staging, "audit");
    writeFileSync(audit, JSON.stringify({ source, importedAt: new Date().toISOString() }) + "\n", {
      mode: 0o600,
    });
    renameSync(audit, destination + ".migration.json");
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
