import { createBgBash } from "../extensions/index.ts";
import { EventEmitter } from "node:events";
import { join } from "node:path";

const dir = process.argv[2];
const hooks = new Map();
const tools = new Map();
const events = new EventEmitter();
const ctx = { cwd: dir, sessionManager: { getSessionId: () => "main-session" }, isIdle: () => true, ui: {} };
createBgBash({ stateDir: dir, tickMs: 50, approval: "off" })({
  events, on(n: string, f: Function) { hooks.set(n, f); }, registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
  registerCommand() {}, registerMessageRenderer() {},
} as never);
await hooks.get("session_start")({}, ctx);
events.emit("pi-stuff:role", { role: "manager", name: "alpha" });
await tools.get("bash_bg").execute("call", { command: 'while ! test -f "' + join(dir, "release") + '"; do sleep .02; done; exit 7', awaited: true, timeout: 25 }, undefined, undefined, ctx);
process.send!("started");
process.once("message", async () => {
  try { await hooks.get("session_shutdown")({ reason: "quit" }, ctx); } catch { process.exitCode = 1; }
  process.disconnect();
});
