import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";

export const kinds = ["pi", "claude", "codex", "agy", "shell"] as const;
export type Kind = (typeof kinds)[number];
export const blockPattern = /^block:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const number = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const blockId = Type.String({ pattern: blockPattern.source });
export const kind = Type.Union(kinds.map((entry) => Type.Literal(entry)));
export const tabNumber = number;
const terminal = "com.superlogical.terminal";
const block = Type.Object({ block_id: blockId, label: Type.String(), creator_name: Type.String() });
const view = Type.Object({
  session_id: Type.String(),
  revision: Type.Integer(),
  windows: Type.Array(
    Type.Object({
      window_id: Type.String(),
      label: Type.String(),
      layers: Type.Array(Type.Object({ blocks: Type.Array(block) })),
    }),
  ),
});
export type View = Static<typeof view>;
const recordOwner = Type.Object({ pid: Type.Integer(), name: Type.String() });
const status = Type.Object({
  id: Type.Optional(Type.String()),
  state: Type.String(),
  updated_at: Type.String(),
  kind: Type.Optional(Type.String()),
  msg: Type.Optional(Type.String()),
  owner: Type.Optional(recordOwner),
});
export type Status = Static<typeof status>;
const exit = Type.Object({ exit_code: Type.Integer(), error: Type.Optional(Type.String()) });
const resume = Type.Object({
  program: Type.Optional(Type.String()),
  command: Type.Array(Type.String()),
  owner: recordOwner,
  reported_at: Type.String(),
});
export type Resume = Static<typeof resume>;
const envelope = Type.Object({
  type: Type.Literal("session_event"),
  payload: Type.Object({ event: Type.Object({ type: Type.String(), payload: Type.Unknown() }) }),
});
const blockEvent = Type.Object({ block_id: blockId, name: Type.String(), payload: Type.Unknown() });
const statusEvent = Type.Object({ id: Type.String(), record: status });
const removed = Type.Object({ ids: Type.Array(Type.String()), reason: Type.String() });
const revision = Type.Object({ revision: Type.Integer() });

export type RexEvent =
  | { type: "view"; revision: number }
  | { type: "status"; block: string; record: Status }
  | { type: "removed"; block: string; reason: string }
  | { type: "exit"; block: string; code: number };

export function parseEvent(value: unknown): RexEvent | undefined {
  if (!Check(envelope, value)) return;
  const { type, payload } = value.payload.event;
  if (type === "session_view_changed" && Check(revision, payload))
    return { type: "view", revision: payload.revision };
  if (type !== "block_event" || !Check(blockEvent, payload)) return;
  const { block_id: block, name, payload: detail } = payload;
  if (name === "program_status_changed" && Check(statusEvent, detail) && detail.id === "") {
    return { type: "status", block, record: detail.record };
  }
  if (name === "program_status_removed" && Check(removed, detail) && detail.ids.includes("")) {
    return { type: "removed", block, reason: detail.reason };
  }
  if (name === "child_exited" && Check(exit, detail))
    return { type: "exit", block, code: detail.exit_code };
}

export interface Tab {
  n: number;
  blockId: string;
  windowId: string;
  label: string;
  kind: Kind;
  taskId?: number;
}

const prefix = "pi-manager:v1:";

export function tag(owner: string, n: number, kind: Kind, taskId?: number): string {
  return `${prefix}${owner}:${n}:${kind}:${taskId ?? "-"}`;
}

export function managed(label: string): boolean {
  return label.startsWith("pi-manager:");
}

export function tabs(snapshot: View, owner: string): Tab[] {
  const scope = `${prefix}${owner}:`;
  const result: Tab[] = [];
  for (const window of snapshot.windows) {
    for (const item of window.layers.flatMap((layer) => layer.blocks)) {
      if (item.creator_name !== terminal || !item.label.startsWith(scope)) continue;
      const parts = item.label.slice(scope.length).split(":");
      if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !Check(kind, parts[1])) continue;
      const n = Number(parts[0]);
      const taskId = parts[2] === "-" ? undefined : Number(parts[2]);
      if (
        !Check(number, n) ||
        (taskId !== undefined && (!/^\d+$/.test(parts[2]) || !Check(number, taskId)))
      )
        continue;
      result.push({
        n,
        kind: parts[1],
        taskId,
        blockId: item.block_id,
        windowId: window.window_id,
        label: window.label.startsWith(`${n} `) ? window.label.slice(`${n} `.length) : window.label,
      });
    }
  }
  return result;
}

export function terminalInView(snapshot: View, id: string) {
  return snapshot.windows
    .flatMap((window) => window.layers.flatMap((layer) => layer.blocks))
    .find((item) => item.block_id === id && item.creator_name === terminal);
}

export class Rex {
  constructor(
    readonly session: string,
    private readonly binary = "rex",
  ) {}

  private command(args: string[], input?: object): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.binary,
        ["--timeout", "8s", ...args, ...(input === undefined ? [] : ["-"])],
        {
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (part: Buffer) => out.push(part));
      child.stderr.on("data", (part: Buffer) => err.push(part));
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(out).toString());
        else reject(new Error(Buffer.concat(err).toString().trim() || `Rex exited (${code})`));
      });
      child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    });
  }

  private async json<S extends TSchema>(
    schema: S,
    args: string[],
    input?: object,
  ): Promise<Static<S>> {
    const value: unknown = JSON.parse(await this.command(args, input));
    if (!Check(schema, value)) throw new Error(`Unexpected Rex reply for ${args.at(-1)}`);
    return value;
  }

  private api<S extends TSchema>(schema: S, name: string, input?: object) {
    return this.json(schema, ["api", "call", "-s", this.session, name], input);
  }

  private method<S extends TSchema>(schema: S, block: string, name: string, input?: object) {
    return this.json(schema, ["block", "call", "-s", this.session, "-b", block, name], input);
  }

  snapshot() {
    return this.api(view, "session.view");
  }

  async status(block: string) {
    const result = await this.method(
      Type.Object({ records: Type.Array(status) }),
      block,
      "program_status",
    );
    return result.records.find((entry) => !entry.id);
  }

  async exit(block: string) {
    const result = await this.method(
      Type.Object({ last_exit: Type.Union([exit, Type.Null()]) }),
      block,
      "process",
    );
    return result.last_exit?.exit_code;
  }

  async child(block: string) {
    const result = await this.method(
      Type.Object({
        child: Type.Union([Type.Object({ pid: Type.Integer(), cwd: Type.String() }), Type.Null()]),
      }),
      block,
      "process",
    );
    return result.child ?? undefined;
  }

  started(pid: number) {
    return new Promise<number | undefined>((done) => {
      const child = spawn("ps", ["-o", "etime=", "-p", String(pid)], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const out: Buffer[] = [];
      child.stdout.on("data", (part: Buffer) => out.push(part));
      child.on("error", () => done(undefined));
      child.on("close", () => {
        const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(
          Buffer.concat(out).toString().trim(),
        );
        if (!match) return done(undefined);
        const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
        done(Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds + 1) * 1000);
      });
    });
  }

  async resume(block: string) {
    const result = await this.method(
      Type.Object({ records: Type.Array(resume) }),
      block,
      "program_resume_records",
    );
    return result.records;
  }

  async create(label: string, tag: string, options: object) {
    const result = await this.api(
      Type.Object({ block_ids: Type.Array(blockId) }),
      "session.new_window",
      {
        window_label: label,
        focus: false,
        layout: { block: { flavor: `${terminal}.shell`, label: tag, options } },
      },
    );
    if (result.block_ids.length !== 1) throw new Error("Rex did not return one worker block");
    return result.block_ids[0];
  }

  async label(block: string, label: string) {
    await this.api(revision, "session.set_block_label", { block_id: block, label });
  }

  async rename(window: string, label: string) {
    await this.command(["window", "rename", "-s", this.session, window, label]);
  }

  async close(block: string) {
    await this.command(["block", "close", "-s", this.session, block]);
  }

  async write(block: string, data: string) {
    const result = await this.method(
      Type.Object({ bytes_written: Type.Integer() }),
      block,
      "write",
      { data },
    );
    if (result.bytes_written !== Buffer.byteLength(data))
      throw new Error("Rex queued an incomplete write");
  }

  screen(block: string) {
    return this.command([
      "block",
      "capture",
      "-s",
      this.session,
      "-b",
      block,
      "--trim",
      "--unwrap",
    ]);
  }

  async format(block: string) {
    const first = await this.method(
      Type.Object({ content: Type.String(), id: Type.Optional(Type.Integer()) }),
      block,
      "format",
      {
        format: "text",
        trim: true,
        unwrap: true,
        max_bytes: 49_152,
      },
    );
    const chunks = [first.content];
    if (first.id !== undefined) {
      let offset = Buffer.byteLength(first.content);
      for (;;) {
        const part = await this.method(
          Type.Object({ data: Type.String(), eof: Type.Boolean() }),
          block,
          "blob_read",
          {
            id: first.id,
            offset,
          },
        );
        chunks.push(part.data);
        if (part.eof) break;
        if (!part.data) throw new Error("Rex blob read stopped before EOF");
        offset += Buffer.byteLength(part.data);
      }
    }
    return chunks.join("");
  }

  async *events(signal: AbortSignal): AsyncGenerator<RexEvent> {
    const child = spawn(this.binary, ["events", "-s", this.session, "--json"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = error;
    });
    const lines = createInterface({ input: child.stdout });
    const abort = () => {
      lines.close();
      child.kill();
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      for await (const line of lines) {
        if (signal.aborted) break;
        const value: unknown = JSON.parse(line);
        const event = parseEvent(value);
        if (event) yield event;
      }
      if (!signal.aborted) throw failure ?? new Error("Rex event stream disconnected");
    } finally {
      signal.removeEventListener("abort", abort);
      abort();
    }
  }
}
