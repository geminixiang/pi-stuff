import { request } from "node:http";
import { port } from "../../mgrd/src/port.ts";

export const retryMs = 10_000;
export type Availability = boolean | "missing" | { rejected: string };

export type Pulled = {
  seq: number;
  level: "urgent" | "general" | "low";
  event: Record<string, unknown>;
};
export type Instructions = Partial<Record<Pulled["level"], string>>;
export type Turn = { mode: "turn" | "steer"; events: number };
export type Transport = (
  method: "GET" | "POST" | "PUT",
  path: string,
  signal: AbortSignal,
  body?: string,
  extra?: Record<string, string>,
) => Promise<{ status: number; body: string }>;

const ingress = "/events";

export type Report = {
  id: string;
  source: "worker" | "bg-bash";
  type: string;
  subject: string;
  owner: string;
  time: string;
  data: Record<string, unknown>;
};

export function refused(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ECONNREFUSED";
}

export async function publish(report: Report, transport: Transport = http) {
  let response: { status: number; body: string };
  try {
    response = await transport(
      "POST",
      ingress,
      AbortSignal.timeout(10_000),
      JSON.stringify({ specversion: "1.0", ...report }),
    );
  } catch (error) {
    if (refused(error)) return "refused";
    throw error;
  }
  if (response.status === 200 || response.status === 201) return "stored";
  if (response.status === 400) return "rejected";
  throw new Error(`mgrd answered ${response.status}`);
}

export const http: Transport = (method, target, signal, body, extra = {}) =>
  new Promise((resolve, reject) => {
    const call = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: target,
        signal,
        headers: {
          ...extra,
          ...(body && {
            "Content-Type":
              target === ingress ? "application/cloudevents+json" : "application/json",
          }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        response.on("error", reject);
      },
    );
    call.on("error", reject);
    call.end(body);
  });

function instructionsFrom(body: string): Instructions {
  const value: unknown = JSON.parse(body);
  if (typeof value !== "object" || value === null) return {};
  const given = new Map<string, unknown>(Object.entries(value));
  const found: Instructions = {};
  for (const level of ["urgent", "general", "low"] as const) {
    const text = given.get(level);
    if (typeof text === "string") found[level] = text;
  }
  return found;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function subscribe(
  signal: AbortSignal,
  name: string,
  deliver: (
    events: Pulled[],
    instructions: Instructions,
    signal: AbortSignal,
  ) => Promise<Turn | undefined>,
  available: (state: Availability) => void,
  transport: Transport = http,
) {
  const path = `/subscriptions/${encodeURIComponent(name)}`;
  let handed = 0;
  let unacked: { seq: number; turn?: Turn } | undefined;
  let rejected: string | undefined;
  while (!signal.aborted) {
    try {
      if (unacked) {
        const response = await transport("GET", "/subscriptions", signal);
        if (signal.aborted) return;
        if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
        const rows = JSON.parse(response.body) as { name: string; cursor: number }[];
        const row = rows.find((item) => item.name === name);
        if (!row || row.cursor >= unacked.seq) {
          unacked = undefined;
          rejected = undefined;
          available(row ? true : "missing");
          continue;
        }
        if (rejected !== undefined) {
          available({ rejected });
          return;
        }
        available(true);
      } else {
        const response = await transport("GET", `${path}/events`, signal);
        if (signal.aborted) return;
        if (response.status === 404) {
          available("missing");
          await pause(retryMs, signal);
          continue;
        }
        if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
        const { events } = JSON.parse(response.body) as { events: Pulled[] };
        available(true);
        const fresh = events.filter(({ seq }) => seq > handed);
        const seq = events[events.length - 1].seq;
        let turn: Turn | undefined;
        if (fresh.length) {
          const found = await transport("GET", `${path}/instructions`, signal);
          if (signal.aborted) return;
          if (found.status !== 200) throw new Error(`mgrd answered ${found.status}`);
          turn = await deliver(fresh, instructionsFrom(found.body), signal);
        }
        if (signal.aborted) return;
        handed = Math.max(handed, seq);
        unacked = { seq, turn };
      }
      const ack = await transport("POST", `${path}/ack`, signal, JSON.stringify(unacked));
      if (signal.aborted) return;
      if (ack.status === 400) {
        rejected = ack.body;
        continue;
      }
      if (ack.status !== 204) throw new Error(`mgrd answered ${ack.status}`);
      unacked = undefined;
    } catch {
      if (signal.aborted) return;
      available(false);
      await pause(retryMs, signal);
    }
  }
}

export { pause };
