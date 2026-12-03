import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Store } from "./store.ts";

export const port = 23380;
const maxBytes = 1 << 20;
const constraintFailed = 19;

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

export function createIngress(store: Store) {
  return createServer(async (request, response) => {
    if (request.url !== "/events") return reply(response, 404);
    if (request.method !== "POST") return reply(response, 405);
    const type = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
    if (type !== "application/cloudevents+json")
      return reply(response, 415, "expected application/cloudevents+json");
    const body = await read(request);
    if (body === undefined) return reply(response, 413);
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return reply(response, 400, "body is not valid JSON");
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return reply(response, 400, "body must be a JSON object");
    try {
      reply(response, store.add(body) === undefined ? 200 : 201);
    } catch (error) {
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === constraintFailed)
        return reply(response, 400, "not a valid CloudEvent");
      reply(response, 500);
      throw error;
    }
  });
}
