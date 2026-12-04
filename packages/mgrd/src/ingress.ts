import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { port } from "./port.ts";
import type { Store } from "./store.ts";

export { port };
const maxBytes = 1 << 20;
const constraintFailed = 19;
const subscriptionPath = /^\/subscriptions\/([^/]+)\/(events|ack|rules)$/;

async function read(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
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
    return { text, value: JSON.parse(text) as unknown };
  } catch {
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
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === constraintFailed)
      return reply(response, 400, "not a valid CloudEvent");
    reply(response, 500);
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
  const { seq, turn } = (parsed.value ?? {}) as { seq?: unknown; turn?: unknown };
  if (!Number.isSafeInteger(seq)) return reply(response, 400, "seq must be an integer");
  const opened = turn as { mode?: unknown; events?: unknown } | undefined;
  if (
    opened !== undefined &&
    !(
      (opened?.mode === "turn" || opened?.mode === "steer") &&
      Number.isSafeInteger(opened.events) &&
      (opened.events as number) > 0
    )
  )
    return reply(response, 400, "turn needs a mode of turn or steer and a positive event count");
  const found = store.ack(
    name,
    seq as number,
    opened as { mode: "turn" | "steer"; events: number } | undefined,
  );
  reply(response, found ? 204 : 404);
}

export function createIngress(store: Store) {
  return createServer(async (request, response) => {
    if (request.url === "/events")
      return request.method === "POST" ? ingest(store, request, response) : reply(response, 405);
    const match = subscriptionPath.exec(request.url ?? "");
    if (!match) return reply(response, 404);
    const [, name, resource] = match;
    const route = `${request.method} ${resource}`;
    if (route === "GET events") return pull(store, name, response);
    if (route === "POST ack") return acknowledge(store, name, request, response);
    if (route === "GET rules") {
      const rules = store.rules(name);
      return rules === undefined ? reply(response, 404) : json(response, rules);
    }
    if (route === "PUT rules") {
      const parsed = await body(request, response, "application/json");
      if (!parsed) return;
      try {
        store.setRules(name, parsed.value);
      } catch (error) {
        return reply(response, 400, (error as Error).message);
      }
      return reply(response, 204);
    }
    reply(response, 405);
  });
}
