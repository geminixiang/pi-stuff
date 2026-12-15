import { createBgBash } from "../extensions/index.ts";
const now = Date.now();
Date.now = () => now + 2 * 24 * 3600_000;
const hooks = new Map();
createBgBash({ stateDir: process.argv[2] })({
  on(n: string, f: Function) { hooks.set(n, f); }, registerTool() {}, registerCommand() {}, registerMessageRenderer() {},
} as never);
await hooks.get("session_start")({}, { sessionManager: { getSessionId: () => "other" }, ui: {} });
