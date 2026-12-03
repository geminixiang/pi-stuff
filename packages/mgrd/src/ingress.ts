import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { CloudEvent, Store } from "./store.ts";

export const port = 23380;
const maxBytes = 1 << 20;
const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const attributeName = /^[a-z0-9]+$/;

export function parseEvent(value: unknown): CloudEvent | string {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "body must be a JSON object";
  const event = value as Record<string, unknown>;
  if (event.specversion !== "1.0") return "specversion must be 1.0";
  for (const name of ["id", "source", "type"])
    if (typeof event[name] !== "string" || event[name] === "")
      return `${name} must be a non-empty string`;
  for (const name of ["subject", "datacontenttype", "dataschema", "time"])
    if (name in event && typeof event[name] !== "string") return `${name} must be a string`;
  if (
    typeof event.time === "string" &&
    !(rfc3339.test(event.time) && Number.isFinite(Date.parse(event.time)))
  )
    return "time must be an RFC 3339 timestamp";
  for (const name of Object.keys(event))
    if (name !== "data" && name !== "data_base64" && !attributeName.test(name))
      return `attribute ${name} must use lowercase letters and digits`;
  return event as CloudEvent;
}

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
    const event = parseEvent(value);
    if (typeof event === "string") return reply(response, 400, event);
    reply(response, store.add(event) ? 201 : 200);
  });
}
