import { request } from "node:http";
import { port } from "../../mgrd/src/port.ts";

export const retryMs = 10_000;
const path = "/subscriptions/manager";

export type Pulled = {
  seq: number;
  level: "urgent" | "general" | "low";
  event: Record<string, unknown>;
};
export type Turn = { mode: "turn" | "steer"; events: number };
export type Transport = (
  method: "GET" | "POST",
  path: string,
  signal: AbortSignal,
  body?: string,
) => Promise<{ status: number; body: string }>;

export const http: Transport = (method, target, signal, body) =>
  new Promise((resolve, reject) => {
    const call = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: target,
        signal,
        headers: body ? { "Content-Type": "application/json" } : {},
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

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function subscribe(
  signal: AbortSignal,
  deliver: (events: Pulled[], signal: AbortSignal) => Promise<Turn | undefined>,
  available: (up: boolean) => void,
  transport: Transport = http,
) {
  let handed = 0;
  let unacked: { seq: number; turn?: Turn } | undefined;
  while (!signal.aborted) {
    try {
      if (!unacked) {
        const response = await transport("GET", `${path}/events`, signal);
        if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
        const { events } = JSON.parse(response.body) as { events: Pulled[] };
        available(true);
        const fresh = events.filter(({ seq }) => seq > handed);
        const seq = Math.max(...events.map((pulled) => pulled.seq));
        const turn = fresh.length ? await deliver(fresh, signal) : undefined;
        if (signal.aborted) return;
        handed = Math.max(handed, seq);
        unacked = { seq, turn };
      }
      const ack = await transport("POST", `${path}/ack`, signal, JSON.stringify(unacked));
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
