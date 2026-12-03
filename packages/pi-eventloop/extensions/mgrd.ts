import { request } from "node:http";
import { port } from "../../mgrd/src/port.ts";

export const retryMs = 10_000;
const path = "/subscriptions/manager";

export type Pulled = {
  seq: number;
  level: "urgent" | "general" | "low";
  event: Record<string, unknown>;
};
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

export async function subscribe(
  signal: AbortSignal,
  deliver: (events: Pulled[]) => void,
  available: (up: boolean) => void,
  transport: Transport = http,
) {
  while (!signal.aborted) {
    try {
      const response = await transport("GET", `${path}/events`, signal);
      if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
      const { events } = JSON.parse(response.body) as { events: Pulled[] };
      available(true);
      deliver(events);
      const ack = await transport(
        "POST",
        `${path}/ack`,
        signal,
        JSON.stringify({ seq: Math.max(...events.map(({ seq }) => seq)) }),
      );
      if (ack.status !== 204) throw new Error(`mgrd answered ${ack.status}`);
    } catch {
      if (signal.aborted) return;
      available(false);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        timer.unref();
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
