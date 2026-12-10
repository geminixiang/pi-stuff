import { ipc as http } from "./ipc.ts";
export { http };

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
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ECONNREFUSED" || error.code === "ENOENT")
  );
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
  ) => Promise<Turn | { retry: Promise<void> } | undefined>,
  available: (state: Availability) => void,
  transport: Transport = http,
) {
  const path = `/subscriptions/${encodeURIComponent(name)}`;
  let handed = 0;
  let unacked: { seq: number; turn?: Turn } | undefined;
  let retry: { seq: number; events: Pulled[]; instructions: Instructions } | undefined;
  let rejected: string | undefined;
  while (!signal.aborted) {
    try {
      if (unacked || retry) {
        const seqToCheck = unacked?.seq ?? retry?.seq ?? 0;
        const response = await transport("GET", "/subscriptions", signal);
        if (signal.aborted) return;
        if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
        const rows = JSON.parse(response.body) as { name: string; cursor: number }[];
        const row = rows.find((item) => item.name === name);
        if (!row || row.cursor >= seqToCheck) {
          unacked = undefined;
          retry = undefined;
          rejected = undefined;
          available(row ? true : "missing");
          continue;
        }
        if (rejected !== undefined) {
          available({ rejected });
          return;
        }
        available(true);
        if (retry) {
          const { seq, events, instructions } = retry;
          const next = await deliver(
            events.filter((event) => event.seq > row.cursor),
            instructions,
            signal,
          );
          if (signal.aborted) return;
          if (next && "retry" in next) {
            await next.retry;
            continue;
          }
          handed = Math.max(handed, seq);
          retry = undefined;
          unacked = { seq, turn: next };
        }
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
          const instructions = instructionsFrom(found.body);
          const next = await deliver(fresh, instructions, signal);
          if (signal.aborted) return;
          if (next && "retry" in next) {
            retry = { seq, events: fresh.filter(({ level }) => level === "urgent"), instructions };
            await next.retry;
            continue;
          }
          turn = next;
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
