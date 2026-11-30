import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { object, recordReply } from "./replies.ts";
import type { Kind } from "./rex.ts";

const here = dirname(fileURLToPath(import.meta.url));
const bypass = {
  claude: "--dangerously-skip-permissions",
  codex: "--dangerously-bypass-approvals-and-sandbox",
  agy: "--dangerously-skip-permissions",
};
export const streams = new Set<Kind>(["claude", "agy"]);
export const lineWorker = (kind: Kind) => kind === "shell" || streams.has(kind);
const quote = (str: string) => `'${str.replaceAll("'", "'\\''")}'`;

export function configuredCommand(kind: Kind, env: NodeJS.ProcessEnv): string[] {
  const key = `PI_MANAGER_${kind.toUpperCase()}_CMD`;
  const raw = env[key];
  if (!raw) return kind === "shell" ? [] : [kind];
  const value: unknown = JSON.parse(raw);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item: unknown) => typeof item === "string" && !item.includes("\0")) ||
    !value[0]
  ) {
    throw new Error(`${key} must be a nonempty JSON command array`);
  }
  return value;
}

export function launchCommand(
  kind: Kind,
  cwd: string,
  journalRoot: string,
  env: NodeJS.ProcessEnv,
) {
  return [
    env.PI_MANAGER_NODE || "node",
    join(here, "worker.ts"),
    "run",
    kind,
    cwd,
    journalRoot,
    ...configuredCommand(kind, env),
  ];
}

export function workerEnv(kind: Kind, env: NodeJS.ProcessEnv, journal: string): NodeJS.ProcessEnv {
  const { PI_MANAGER_ENABLED: _enabled, PI_MANAGER_OWNER_BLOCK: _owner, ...worker } = env;
  worker.PI_MANAGER_ROLE = "worker";
  if (kind === "pi") worker.PI_BG_BASH_APPROVAL = "off";
  worker.PI_MANAGER_REPLY_DIR = journal;
  return worker;
}

export function agentsArgs(
  kind: Exclude<Kind, "shell">,
  command: string[],
  cwd: string,
  journal: string,
) {
  const [program, ...args] = command;
  const mark = args.indexOf("--");
  const before = mark < 0 ? args : args.slice(0, mark);
  const after = mark < 0 ? [] : args.slice(mark);
  const hook = [process.execPath, join(here, "worker.ts"), "hook", journal].map(quote).join(" ");
  const add = (flag: string) => {
    if (!before.includes(flag)) before.push(flag);
  };
  if (kind === "pi") {
    if (before.includes("--no-approve") || before.includes("-na"))
      throw new Error("Pi manager workers require per-run trust");
    if (!before.includes("-a")) add("--approve");
    before.push("-e", join(here, "pi-reply.ts"));
  } else {
    add(bypass[kind]);
    if (kind === "claude") {
      if (before.some((arg) => arg === "--settings" || arg.startsWith("--settings="))) {
        throw new Error("Claude worker Stop hook owns --settings");
      }
      before.push(
        "--settings",
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hook }] }] } }),
      );
      if (!before.includes("-p")) add("--print");
      add("--verbose");
    } else if (kind === "codex") {
      add("--dangerously-bypass-hook-trust");
      before.push(
        "-c",
        `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
        "-c",
        `hooks.Stop=[{hooks=[{type="command",command=${JSON.stringify(hook)}}]}]`,
      );
    }
    if (streams.has(kind))
      before.push("--input-format", "stream-json", "--output-format", "stream-json");
  }
  return [program, ...before, ...after];
}

function status(state: "idle" | "working" | "done" | "error", kind: Kind) {
  process.stdout.write(`\u001b]7501;state=${state}:app=${kind}\u001b\\`);
}

function terminalText(text: string) {
  const safe = [...text]
    .filter(
      (char) =>
        char === "\n" || char === "\t" || (char >= " " && !(char >= "\x7f" && char <= "\x9f")),
    )
    .join("");
  process.stdout.write(`${safe.trimEnd()}\n`);
}

async function executable(command: string, env: NodeJS.ProcessEnv) {
  if (isAbsolute(command) || command.includes("/")) return resolve(command);
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const path = resolve(dir, command);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if (!object(error) || !["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code)))
        throw error;
    }
  }
  throw new Error(`Worker command not found: ${basename(command)}`);
}

async function inherit(command: string[], env: NodeJS.ProcessEnv) {
  const path = await executable(command[0], env);
  if (process.execve) process.execve(path, [path, ...command.slice(1)], env);
  const child = spawn(path, command.slice(1), { stdio: "inherit", env });
  await new Promise<void>((done, fail) => {
    child.once("error", fail);
    child.once("exit", (code) => {
      process.exitCode = code ?? 1;
      done();
    });
  });
}

function inputLine(line: string): string {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "string" || !value.trim())
    throw new Error("Worker expects a JSON string from worker_send");
  return value;
}

function input() {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  return createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
}

function restoreInput() {
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.stdin.pause();
}

async function shell(command: string[], env: NodeJS.ProcessEnv) {
  if (!command.length) {
    const lines = input();
    try {
      terminalText("Ready for one shell command");
      status("idle", "shell");
      for await (const line of lines) {
        command = [env.SHELL || "sh", "-c", inputLine(line)];
        break;
      }
    } finally {
      lines.close();
      restoreInput();
    }
  }
  if (!command.length) return;
  status("working", "shell");
  await inherit(command, env);
}

async function streaming(
  kind: "claude" | "agy",
  command: string[],
  env: NodeJS.ProcessEnv,
  journal: string,
) {
  const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "inherit"], env });
  const lines = input();
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = lines[Symbol.asyncIterator]();
  const events = output[Symbol.asyncIterator]();
  const exit = new Promise<never>((_done, fail) => {
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.once("exit", (code) => fail(new Error(`${kind} exited (${code ?? "signal"})`)));
  });
  try {
    status("idle", kind);
    for (;;) {
      const line = await Promise.race([messages.next(), exit]);
      if (line.done) break;
      const message = inputLine(line.value);
      const data =
        kind === "claude"
          ? { type: "user", message: { role: "user", content: message } }
          : { event: "user", message: { content: message } };
      status("working", kind);
      child.stdin.write(`${JSON.stringify(data)}\n`);
      for (;;) {
        const line = await Promise.race([events.next(), exit]);
        if (line.done) throw new Error(`${kind} result stream ended`);
        const event: unknown = JSON.parse(line.value);
        if (!object(event) || event[kind === "claude" ? "type" : "event"] !== "result") continue;
        const reply = kind === "agy" && object(event.result) ? event.result.response : event.result;
        if (typeof reply === "string" && reply.trim()) {
          if (kind === "agy" && !event.is_error)
            await recordReply(journal, { text: reply, source: "agy-stream" });
          terminalText(reply);
          status(event.is_error ? "error" : "done", kind);
        } else {
          terminalText(`${kind} returned no response`);
          status("error", kind);
        }
        break;
      }
    }
  } finally {
    lines.close();
    output.close();
    child.kill();
    restoreInput();
  }
}

async function hook(journal: string) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const event: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    object(event) &&
    typeof event.last_assistant_message === "string" &&
    event.last_assistant_message.trim()
  ) {
    await recordReply(journal, { text: event.last_assistant_message, source: "stop-hook" });
  }
}

async function main(args: string[]) {
  const [mode, value, cwd, root, ...command] = args;
  if (mode === "hook" && value) return hook(value);
  if (
    mode !== "run" ||
    (value !== "pi" &&
      value !== "claude" &&
      value !== "codex" &&
      value !== "agy" &&
      value !== "shell")
  ) {
    throw new Error("Invalid worker invocation");
  }
  const block = process.env.REX_BLOCK;
  if (!block || !/^block:[0-9a-f-]{36}$/.test(block))
    throw new Error("Worker launcher needs REX_BLOCK");
  const journal = join(root, block.slice(6));
  const env = workerEnv(value, process.env, journal);
  if (value === "shell") return shell(command, env);
  const argv = agentsArgs(value, command.length ? command : [value], cwd, journal);
  return value === "claude" || value === "agy"
    ? streaming(value, argv, env, journal)
    : inherit(argv, env);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    terminalText(error instanceof Error ? error.message : "Worker failed");
    process.exitCode = 1;
  });
}
