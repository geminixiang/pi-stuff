import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createBgBash } from "../extensions/index.ts";

const [dir, pause] = process.argv.slice(2);
const tools = new Map();
createBgBash({ stateDir: dir, approval: "off" })({
  on() {}, registerCommand() {}, registerMessageRenderer() {}, registerTool(t: { name: string }) { tools.set(t.name, t); },
} as never);
if (pause) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === join(dir, "jobs.json")) {
      process.send!("before rename");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    rename(from, to);
  };
  syncBuiltinESMExports();
}
const r = await tools.get("bash_bg").execute("call", { command: "true", at: "+1h" }, undefined, undefined,
  { cwd: dir, isIdle: () => true, sessionManager: { getSessionId: () => "writer" } });
console.log(r.details.id);
