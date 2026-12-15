import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function interruptRegistry(t: TestContext, dir: string, reject: (jobs: any[]) => boolean) {
  const rename = fs.renameSync;
  let hits = 0;
  const fault = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === join(dir, "jobs.json") && reject(JSON.parse(fs.readFileSync(from, "utf8")).jobs)) {
      hits++;
      throw Object.assign(new Error("simulated registry fault"), { code: "EIO" });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
  return () => hits;
}
