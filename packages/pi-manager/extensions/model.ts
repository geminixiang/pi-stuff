import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { object } from "./replies.ts";
import { blockPattern, isManagerName } from "./rex.ts";

type Thinking = Parameters<ExtensionAPI["setThinkingLevel"]>[0];
const levels = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
type Registry = Pick<ExtensionContext["modelRegistry"], "find" | "hasConfiguredAuth">;

export function resolveWorkerModel(value: string, registry: Registry) {
  const separator = value.indexOf("/");
  if (separator < 1) throw new Error("Expected provider/model[:thinking]");
  const provider = value.slice(0, separator);
  const ref = value.slice(separator + 1);
  const suffix = ref.lastIndexOf(":");
  const level = suffix < 0 ? "" : ref.slice(suffix + 1);
  const thinking = levels.has(level) ? (level as Thinking) : undefined;
  const model = registry.find(provider, thinking === undefined ? ref : ref.slice(0, suffix));
  if (!model || !ref) throw new Error("Unknown Pi model; model unchanged");
  if (!registry.hasConfiguredAuth(model))
    throw new Error("Model has no authentication; model unchanged");
  return { model, thinking };
}

type Request = { id: string; owner: string; n: number; model: string };
type Result = { model: string; error?: string; pending?: true };

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (!object(error) || error.code !== "ENOENT")) throw error;
  }
}

function atomic(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export class ModelRequests {
  private readonly directory: string;
  private readonly requestPath: string;
  private readonly resultPath: string;

  constructor(agentDir: string, blockId: string) {
    if (!blockPattern.test(blockId)) throw new Error("Invalid Rex block ID");
    this.directory = join(agentDir, "pi-manager", "model-requests");
    this.requestPath = join(this.directory, `${blockId}.json`);
    this.resultPath = join(this.directory, `${blockId}.result.json`);
  }

  submit(owner: string, n: number, model: string) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const request = { id: randomUUID(), owner, n, model };
    atomic(this.requestPath, request);
    return request;
  }

  request(): Request | undefined {
    const value = read(this.requestPath);
    if (
      object(value) &&
      typeof value.id === "string" &&
      typeof value.owner === "string" &&
      isManagerName(value.owner) &&
      typeof value.n === "number" &&
      Number.isSafeInteger(value.n) &&
      value.n > 0 &&
      typeof value.model === "string"
    )
      return { id: value.id, owner: value.owner, n: value.n, model: value.model };
  }

  result(id = this.request()?.id): (Result & { id: string }) | undefined {
    const value = read(this.resultPath);
    if (
      id &&
      object(value) &&
      value.id === id &&
      typeof value.model === "string" &&
      (value.error === undefined || typeof value.error === "string")
    )
      return {
        id,
        model: value.model,
        ...(value.pending === true ? { pending: true } : {}),
        ...(value.error === undefined ? {} : { error: value.error }),
      };
  }

  acknowledge(request: Request, result: Result) {
    atomic(this.resultPath, { id: request.id, ...result });
  }

  watch(changed: () => void, failed: (error: Error) => void) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const watcher = watch(this.directory, { persistent: false }, (_event, filename) => {
      if (!filename || filename === basename(this.requestPath)) changed();
    });
    watcher.on("error", failed);
    return () => watcher.close();
  }
}

export function watchWorkerModel(
  box: ModelRequests,
  pi: Pick<ExtensionAPI, "setModel" | "setThinkingLevel">,
  ctx: Pick<ExtensionContext, "model" | "thinkingLevel" | "isIdle" | "hasPendingMessages"> & {
    modelRegistry: Registry;
    ui: Pick<ExtensionContext["ui"], "notify">;
  },
  ownsWorker: (owner: string, n: number) => Promise<boolean>,
) {
  let stopped = false;
  let processing = false;
  let changed = false;
  const idle = () => !stopped && ctx.isIdle() && !ctx.hasPendingMessages();
  const currentModel = () =>
    ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${ctx.thinkingLevel}` : "unknown";
  const failed = (error: unknown) =>
    ctx.ui.notify(`Worker model request: ${String(error)}`, "warning");

  async function drain() {
    changed = true;
    if (processing || stopped) return;
    processing = true;
    try {
      while (changed && !stopped) {
        changed = false;
        const request = box.request();
        if (!request) continue;
        const previous = box.result(request.id);
        if (previous && !previous.pending) continue;
        let error: string | undefined;
        try {
          const choice = resolveWorkerModel(request.model, ctx.modelRegistry);
          if (!(await ownsWorker(request.owner, request.n)))
            throw new Error("Worker ownership changed");
          if (stopped || box.request()?.id !== request.id) continue;
          if (!idle()) {
            if (!previous) box.acknowledge(request, { model: currentModel(), pending: true });
            continue;
          }
          if (!(await pi.setModel(choice.model)))
            throw new Error("Model has no authentication; model unchanged");
          if (choice.thinking !== undefined) pi.setThinkingLevel(choice.thinking);
        } catch (cause) {
          error = cause instanceof Error ? cause.message : "Could not set the model";
        }
        if (!stopped && box.request()?.id === request.id) {
          box.acknowledge(request, { model: currentModel(), error });
          if (error) failed(error);
        }
      }
    } catch (error) {
      if (!stopped) failed(error);
    } finally {
      processing = false;
    }
  }

  const close = box.watch(() => void drain(), failed);
  void drain();
  return {
    drain,
    close: () => {
      stopped = true;
      close();
    },
  };
}
