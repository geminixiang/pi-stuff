import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { codeIdentity } from "./code.ts";
import { port } from "./port.ts";
import type { Store } from "./store.ts";
import { ValidationError } from "./subscription.ts";

export { port };
const running = { started: new Date(performance.timeOrigin).toISOString(), code: codeIdentity() };
const maxBytes = 1 << 20;
const constraintFailed = 19;
const subscriptionPath =
  /^\/subscriptions\/([^/]+)\/(events|ack|rules|instructions|rename|worker-model)$/;
const workerPath = /^\/workers\/(block:[0-9a-f-]{36})$/;
const piModel = /^[\w.-]+\/[\w./-]+(?::[\w-]+)?$/;
const subscriptionResource = /^\/subscriptions\/([^/]+)$/;

function sqliteError(error: unknown): error is Error & { code: "ERR_SQLITE_ERROR" } {
  return error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR";
}

function isConstraint(error: unknown) {
  return (
    sqliteError(error) &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    error.errcode % 256 === constraintFailed
  );
}

async function read(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("expected request bytes");
    size += chunk.length;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, status: number, message?: string) {
  response.writeHead(status, message ? { "Content-Type": "text/plain; charset=utf-8" } : {});
  response.end(message);
}

function json(response: ServerResponse, value: unknown) {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage, response: ServerResponse, media: string) {
  const type = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type !== media) return reply(response, 415, `expected ${media}`);
  const text = await read(request);
  if (text === undefined) return reply(response, 413);
  try {
    const value: unknown = JSON.parse(text);
    return { text, value };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return reply(response, 400, "body is not valid JSON");
  }
}

async function ingest(store: Store, request: IncomingMessage, response: ServerResponse) {
  const parsed = await body(request, response, "application/cloudevents+json");
  if (!parsed) return;
  const { text, value } = parsed;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return reply(response, 400, "body must be a JSON object");
  try {
    reply(response, store.add(text) === undefined ? 200 : 201);
  } catch (error) {
    if (isConstraint(error)) return reply(response, 400, "not a valid CloudEvent");
    throw error;
  }
}

async function pull(store: Store, name: string, response: ServerResponse) {
  const closed = new AbortController();
  response.on("close", () => closed.abort());
  while (!closed.signal.aborted) {
    const events = store.pending(name);
    if (!events) return reply(response, 404);
    if (events.length) return json(response, { events });
    await store.wait(closed.signal);
  }
}

async function acknowledge(
  store: Store,
  name: string,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const parsed = await body(request, response, "application/json");
  if (!parsed) return;
  const value = parsed.value;
  if (
    !value ||
    typeof value !== "object" ||
    !("seq" in value) ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq)
  )
    return reply(response, 400, "seq must be an integer");
  const turn = "turn" in value ? value.turn : undefined;
  let opened: { mode: "turn" | "steer"; events: number } | undefined;
  if (turn !== undefined) {
    if (
      !turn ||
      typeof turn !== "object" ||
      !("mode" in turn) ||
      (turn.mode !== "turn" && turn.mode !== "steer") ||
      !("events" in turn) ||
      typeof turn.events !== "number" ||
      !Number.isSafeInteger(turn.events) ||
      turn.events <= 0
    )
      return reply(response, 400, "turn needs a mode of turn or steer and a positive event count");
    opened = { mode: turn.mode, events: turn.events };
  }
  const result = store.ack(name, value.seq, opened);
  if (result === "ahead") return reply(response, 400, "seq is ahead of the event log");
  reply(response, result === "ok" ? 204 : 404);
}

async function handle(store: Store, request: IncomingMessage, response: ServerResponse) {
  if (request.url === "/")
    return request.method === "GET" ? json(response, running) : reply(response, 405);
  if (request.url === "/subscriptions")
    return request.method === "GET" ? json(response, store.subscriptions()) : reply(response, 405);
  if (request.url === "/events")
    return request.method === "POST" ? ingest(store, request, response) : reply(response, 405);
  const worker = workerPath.exec(request.url ?? "");
  if (worker) {
    const [, blockId] = worker;
    if (request.method === "GET") {
      const facts = store.workerFacts(blockId);
      return facts ? json(response, facts) : reply(response, 404);
    }
    if (request.method !== "PUT") return reply(response, 405);
    const parsed = await body(request, response, "application/json");
    if (!parsed) return;
    const value = parsed.value;
    if (!value || typeof value !== "object")
      return reply(response, 400, "worker facts must be an object");
    const { harness, model, cwd, taskId, createdAt, previousBlockId } = value as Record<
      string,
      unknown
    >;
    if (
      typeof harness !== "string" ||
      !["pi", "claude", "codex", "agy", "shell"].includes(harness) ||
      (model !== undefined &&
        (harness !== "pi" || typeof model !== "string" || !piModel.test(model))) ||
      typeof cwd !== "string" ||
      !cwd ||
      typeof createdAt !== "number" ||
      !Number.isSafeInteger(createdAt) ||
      (taskId !== undefined &&
        (typeof taskId !== "number" || !Number.isSafeInteger(taskId) || taskId < 1)) ||
      (previousBlockId !== undefined &&
        (typeof previousBlockId !== "string" || !workerPath.test(`/workers/${previousBlockId}`)))
    )
      return reply(response, 400, "invalid worker facts");
    try {
      return reply(
        response,
        store.putWorker({ blockId, harness, model, cwd, taskId, createdAt }, previousBlockId)
          ? 204
          : 404,
      );
    } catch (error) {
      if (isConstraint(error)) return reply(response, 409);
      throw error;
    }
  }
  const whole = subscriptionResource.exec(request.url ?? "");
  if (whole)
    return request.method === "DELETE"
      ? reply(response, store.remove(whole[1]) ? 204 : 404)
      : reply(response, 405);
  const match = subscriptionPath.exec(request.url ?? "");
  if (!match) return reply(response, 404);
  const [, name, resource] = match;
  const route = `${request.method} ${resource}`;
  if (route === "GET worker-model") {
    const model = store.workerModel(name);
    return model === undefined ? reply(response, 404) : json(response, model);
  }
  if (route === "PUT worker-model") {
    const parsed = await body(request, response, "application/json");
    if (!parsed) return;
    if (typeof parsed.value !== "string" || !piModel.test(parsed.value))
      return reply(response, 400, "expected a Pi provider/model[:thinking]");
    return reply(response, store.setWorkerModel(name, parsed.value) ? 204 : 404);
  }
  if (route === "GET events") return pull(store, name, response);
  if (route === "POST ack") return acknowledge(store, name, request, response);
  if (route === "POST rename") {
    const parsed = await body(request, response, "application/json");
    if (!parsed) return;
    const value = parsed.value;
    if (!value || typeof value !== "object" || !("name" in value) || typeof value.name !== "string")
      return reply(response, 400, "name must be a string");
    const result = store.rename(name, value.name);
    if (result === "invalid")
      return reply(response, 400, "names use lowercase letters, digits and hyphens");
    if (result === "exists") return reply(response, 409, `subscription ${value.name} exists`);
    return reply(response, result === "ok" ? 204 : 404);
  }
  if (route === "GET rules") {
    const rules = store.rules(name);
    return rules === undefined ? reply(response, 404) : json(response, rules);
  }
  if (route === "PUT rules") {
    const parsed = await body(request, response, "application/json");
    if (!parsed) return;
    if (request.headers["if-none-match"] === "*" && store.rules(name) !== undefined)
      return reply(response, 412, `subscription ${name} exists`);
    try {
      store.setRules(name, parsed.value);
    } catch (error) {
      if (error instanceof ValidationError) return reply(response, 400, error.message);
      if (isConstraint(error)) return reply(response, 400, "invalid subscription or rules");
      throw error;
    }
    return reply(response, 204);
  }
  if (route === "GET instructions") {
    const instructions = store.instructions(name);
    return instructions === undefined ? reply(response, 404) : json(response, instructions);
  }
  if (route === "PUT instructions") {
    const parsed = await body(request, response, "application/json");
    if (!parsed) return;
    let found: boolean;
    try {
      found = store.setInstructions(name, parsed.value);
    } catch (error) {
      if (error instanceof ValidationError) return reply(response, 400, error.message);
      throw error;
    }
    return found
      ? reply(response, 204)
      : reply(response, 404, `no subscription ${name}; PUT its rules first`);
  }
  reply(response, 405);
}

export function createIngress(store: Store) {
  return createServer(async (request, response) => {
    try {
      await handle(store, request, response);
    } catch (error) {
      if (request.destroyed && !request.complete) {
        console.error("mgrd client disconnected during upload");
        response.destroy();
        return;
      }
      if (!sqliteError(error) && !(error instanceof ValidationError)) throw error;
      console.error("mgrd request failed", error);
      if (!response.destroyed) {
        if (response.headersSent) response.destroy();
        else reply(response, 500);
      }
    }
  });
}
