import { createBgBash } from "../extensions/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const [dir, worker] = process.argv.slice(2);
const tools = new Map();
const hooks = new Map();
const open = () => createBgBash({ stateDir: dir, approval: "off" })({
  on(name: string, handler: Function) { hooks.set(name, handler); },
  registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
  registerMessageRenderer() {}, registerCommand() {},
} as unknown as ExtensionAPI);
const ctx = { cwd: dir, isIdle: () => true, sessionManager: { getSessionId: () => worker } };
open();
process.send!("ready");
process.once("message", async () => {
  const records: { id: string; command: string }[] = [];
  for (let i = 0; i < 25; i++) {
    const command = "echo worker-" + worker + "-" + i;
    const result = await tools.get("bash_bg").execute("call", { command, at: "+1h" }, undefined, undefined, ctx);
    records.push({ id: result.details.id, command });
  }
  process.send!(records);
  process.once("message", async () => {
    for (const { id } of records.filter((_, i) => i % 2 === 0)) {
      await tools.get("bash_bg_kill").execute("kill", { id }, undefined, undefined, ctx);
    }
    await hooks.get("session_shutdown")({ reason: "reload" }, ctx);
    open();
    await hooks.get("session_start")({}, ctx);
    const list = await tools.get("bash_bg_output").execute("list", { all: true }, undefined, undefined, ctx);
    process.send!(list.content[0].text);
    process.disconnect();
  });
});
