import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const workerModelName = "worker-model";
const modelSpec = /^([\w.-]+)\/([\w./-]+)(?::(off|minimal|low|medium|high|xhigh|max))?$/;
type Thinking = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

export function parseWorkerModel(value: string) {
  const match = modelSpec.exec(value);
  if (match)
    return { provider: match[1], id: match[2], thinking: match[3] as Thinking | undefined };
}

export async function workerModelCommand(
  args: string,
  ctx: Pick<ExtensionContext, "isIdle" | "hasPendingMessages"> & {
    ui: Pick<ExtensionContext["ui"], "notify">;
    modelRegistry: Pick<ExtensionContext["modelRegistry"], "find">;
  },
  pi: Pick<ExtensionAPI, "setModel" | "setThinkingLevel">,
  manager = false,
) {
  const [value, receipt, ...rest] = args.trim().split(/\s+/);
  if (!receipt || !/^[0-9a-f]{8}$/.test(receipt) || rest.length) {
    ctx.ui.notify("Invalid worker model command", "error");
    return;
  }
  const notify = (state: "ok" | "error" | "busy", message: string) =>
    ctx.ui.notify(`pm:${receipt}:${state} ${message}`, state === "ok" ? "info" : "error");
  if (manager) return notify("error", "This session is a manager, not a worker");
  if (!ctx.isIdle() || ctx.hasPendingMessages()) return notify("busy", "Worker is busy");
  const spec = parseWorkerModel(value);
  const model = spec && ctx.modelRegistry.find(spec.provider, spec.id);
  if (!model || !spec) return notify("error", "Unknown Pi model; model unchanged");
  try {
    if (!(await pi.setModel(model)))
      return notify("error", "Model has no authentication; model unchanged");
    if (spec.thinking !== undefined) pi.setThinkingLevel(spec.thinking);
    notify("ok", `Switched to ${value}`);
  } catch (error) {
    notify("error", error instanceof Error ? error.message : "Could not set the model");
  }
}
