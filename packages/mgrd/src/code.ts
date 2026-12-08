import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const sourceDir = fileURLToPath(new URL(".", import.meta.url));

export function codeIdentity(dir = sourceDir) {
  const hash = createHash("sha256");
  for (const name of readdirSync(dir)
    .filter((each) => each.endsWith(".ts"))
    .sort()) {
    hash
      .update(name)
      .update("\0")
      .update(readFileSync(join(dir, name)))
      .update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}
