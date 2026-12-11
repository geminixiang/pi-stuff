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
  source: "worker" | "bg-bash" | "manager";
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
    retry: boolean,
  ) => Promise<{ outcome: Promise<Turn | { retry: Promise<void> } | undefined> } | undefined>,
  reportAvailability: (state: Availability) => void,
  transport: Transport = http,
  delivered: () => ReadonlySet<number> = () => new Set(),
) {
  const path = `/subscriptions/${encodeURIComponent(name)}`;
  let handed = 0;
  let unreachable = false;
  function available(state: Availability) {
    unreachable = state === false;
    reportAvailability(state);
  }

  type Batch = {
    seq: number;
    urgent: Pulled[];
    instructions: Instructions;
    state: "in-flight" | "parked" | "retry" | "ready";
    turn?: Turn;
    check: boolean;
    rejected?: string;
  };
  const pending: Batch[] = [];
  let pull: AbortController | undefined;

  async function dispatch(batch: Batch, events: Pulled[], retry: boolean) {
    batch.state = "in-flight";
    const delivery = await deliver(events, batch.instructions, signal, retry);
    if (signal.aborted) return;
    void Promise.resolve(delivery?.outcome).then((result) => {
      if (signal.aborted) return;
      if (result && "retry" in result) {
        batch.state = "parked";
        void result.retry.then(() => {
          if (signal.aborted) return;
          batch.state = "retry";
          pull?.abort();
        });
      } else {
        batch.state = "ready";
        batch.turn = result;
        pull?.abort();
      }
    });
  }

  async function cursor() {
    const response = await transport("GET", "/subscriptions", signal);
    if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
    const rows = JSON.parse(response.body) as { name: string; cursor: number }[];
    return rows.find((row) => row.name === name)?.cursor;
  }

  while (!signal.aborted) {
    try {
      const first = pending[0];
      if (first?.state === "ready") {
        if (first.check) {
          const current = await cursor();
          if (signal.aborted) return;
          if (current === undefined || current >= first.seq) {
            pending.shift();
            available(current === undefined ? "missing" : true);
            continue;
          }
          if (first.rejected !== undefined) {
            available({ rejected: first.rejected });
            return;
          }
        }
        first.check = true;
        const ack = await transport(
          "POST",
          `${path}/ack`,
          signal,
          JSON.stringify({ seq: first.seq, turn: first.turn }),
        );
        if (signal.aborted) return;
        if (ack.status === 400) first.rejected = ack.body;
        else if (ack.status === 204) pending.shift();
        else throw new Error(`mgrd answered ${ack.status}`);
        available(true);
        continue;
      }
      const retry = pending.find((batch) => batch.state === "retry");
      if (retry) {
        const current = await cursor();
        if (signal.aborted) return;
        if (current === undefined || current >= retry.seq) {
          pending.splice(pending.indexOf(retry), 1);
          available(current === undefined ? "missing" : true);
        } else {
          await dispatch(
            retry,
            retry.urgent.filter((event) => event.seq > current),
            true,
          );
        }
        continue;
      }

      if (unreachable) {
        const current = await cursor();
        if (signal.aborted) return;
        available(current === undefined ? "missing" : true);
      }
      pull = new AbortController();
      const reading = pull;
      const readSignal = AbortSignal.any([signal, reading.signal]);
      try {
        const response = await transport("GET", `${path}/events`, readSignal);
        if (signal.aborted) return;
        if (response.status === 404) {
          available("missing");
          await pause(retryMs, readSignal);
          continue;
        }
        if (response.status !== 200) throw new Error(`mgrd answered ${response.status}`);
        const { events } = JSON.parse(response.body) as { events: Pulled[] };
        available(true);
        const fresh = events.filter(({ seq }) => seq > handed);
        if (!fresh.length) {
          await pause(100, readSignal);
          continue;
        }
        pull = undefined;
        const found = await transport("GET", `${path}/instructions`, signal);
        if (signal.aborted) return;
        if (found.status !== 200) throw new Error(`mgrd answered ${found.status}`);
        const seen = delivered();
        const restored = fresh.some(({ level, seq }) => level === "urgent" && seen.has(seq));
        const current = restored ? await cursor() : 0;
        if (signal.aborted) return;
        if (current === undefined) {
          available("missing");
          continue;
        }
        const groups: { events: Pulled[]; retry?: boolean }[] = [{ events: [] }];
        for (const event of fresh) {
          if (event.seq <= current) continue;
          let group = groups[groups.length - 1];
          if (event.level === "urgent") {
            const retry = seen.has(event.seq);
            if (group.retry !== undefined && group.retry !== retry) {
              group = { events: [] };
              groups.push(group);
            }
            group.retry = retry;
          }
          group.events.push(event);
        }
        const instructions = instructionsFrom(found.body);
        handed = Math.max(handed, current);
        for (const group of groups) {
          if (!group.events.length) continue;
          const batch: Batch = {
            seq: group.events[group.events.length - 1].seq,
            urgent: group.events.filter(({ level }) => level === "urgent"),
            instructions,
            state: "in-flight",
            check: false,
          };
          await dispatch(batch, group.events, group.retry === true);
          handed = batch.seq;
          pending.push(batch);
        }
      } catch (error) {
        if (!reading.signal.aborted) throw error;
      } finally {
        pull = undefined;
      }
    } catch {
      if (signal.aborted) return;
      available(false);
      await pause(retryMs, signal);
    }
  }
}

export { pause };
