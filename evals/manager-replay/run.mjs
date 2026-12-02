import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { pending } from "../../packages/pi-eventloop/extensions/queue.mjs";
import { inboxMetrics } from "./inbox.mjs";
import { ticks, check } from "./replay.mjs";

const { values } = parseArgs({
  options: {
    model: { type: "string", multiple: true },
    runs: { type: "string", default: "1" },
    suite: { type: "string" },
    scenario: { type: "string" },
    pi: { type: "string", default: "pi" },
    "provider-extension": { type: "string" },
  },
});
const models = values.model ?? ["cliproxyapi/gpt-6.2-sol:low"];
const repetitions = Number(values.runs);
if (
  !Number.isInteger(repetitions) ||
  repetitions < 1 ||
  models.some((model) => !model.startsWith("cliproxyapi/"))
)
  throw new Error("Use --model cliproxyapi/MODEL --runs N");
const home = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const provider =
  (values["provider-extension"] && resolve(values["provider-extension"])) ||
  join(home, "npm/node_modules/@router-for-me/pi-cliproxyapi-provider/extensions/index.ts");
const eventsExtension = fileURLToPath(
  new URL("../../packages/pi-eventloop/extensions/index.ts", import.meta.url),
);
const manager = fileURLToPath(
  new URL("../../packages/pi-manager/extensions/index.ts", import.meta.url),
);
const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));
const suite = values.suite ? resolve(values.suite) : import.meta.dirname;
const actionsFile = join(suite, "actions.json");
const scenarios = JSON.parse(readFileSync(join(suite, "scenarios.json"), "utf8")).filter(
  ({ id }) => !values.scenario || values.scenario === id,
);
if (!scenarios.length) throw new Error("No matching replay scenarios");
const results = [];

async function run(model, scenario, attempt) {
  const dir = mkdtempSync(join(tmpdir(), "manager-replay-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { mode: 0o700 });
  const credentials = [];
  const authPath = join(home, "auth.json");
  const configPath = join(home, "cliproxyapi.json");
  if (existsSync(authPath)) {
    const { cliproxyapi } = JSON.parse(readFileSync(authPath, "utf8"));
    if (cliproxyapi) {
      const auth = join(agentDir, "auth.json");
      writeFileSync(auth, JSON.stringify({ cliproxyapi }), { mode: 0o600 });
      credentials.push(auth);
    }
  }
  if (existsSync(configPath)) {
    const config = join(agentDir, "cliproxyapi.json");
    copyFileSync(configPath, config);
    credentials.push(config);
  }
  const queue = join(agentDir, "eventloop.jsonl");
  const log = join(dir, "actions.jsonl");
  const child = spawn(
    values.pi,
    [
      "--mode",
      "rpc",
      "--offline",
      "--no-extensions",
      "--no-builtin-tools",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-approve",
      "--agent-dir",
      agentDir,
      "--replay-actions",
      actionsFile,
      "--replay-log",
      log,
      "--model",
      model,
      "--session",
      join(dir, "session.jsonl"),
      "-e",
      provider,
      "-e",
      eventsExtension,
      "-e",
      manager,
      "-e",
      fixture,
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        REX_BLOCK: undefined,
      },
    },
  );
  const replies = [];
  const failures = [];
  let sequence = 0;
  let error;
  child.on("error", (failure) => {
    error = failure;
  });
  child.stderr.on("data", (data) => failures.push(data.toString()));
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    if (line.startsWith("{")) replies.push(JSON.parse(line));
  });
  const closed = new Promise((resolve) => child.once("close", resolve));

  async function waitFor(test) {
    const end = Date.now() + 75000;
    while (Date.now() < end && child.exitCode === null && !error) {
      const result = test();
      if (result) return result;
      await sleep(30);
    }
    throw error ?? new Error("Pi did not complete the replay step");
  }

  async function call(type, fields) {
    const id = String(++sequence);
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const response = await waitFor(() =>
      replies.find((item) => item.type === "response" && item.id === id),
    );
    if (!response.success) throw new Error(response.error);
    return response.data;
  }
  let failure;
  try {
    child.stdin.on("error", (fault) => {
      error = fault;
    });
    await call("prompt", { message: "/manager on" });
    for (const tick of ticks(scenario.events)) {
      const start = replies.length;
      await call("prompt", {
        message: "/replay-tick " + JSON.stringify({ ...tick, inbox: scenario.inbox }),
      });
      await waitFor(
        () =>
          pending(queue).length === 0 &&
          replies.slice(start).some((row) => row.type === "agent_settled"),
      );
    }
  } catch (cause) {
    failure = String(cause);
  } finally {
    child.stdin.end();
    await Promise.race([
      closed,
      sleep(1000, undefined, { ref: false }).then(() => child.kill("SIGKILL")),
    ]);
    writeFileSync(join(dir, "rpc.jsonl"), replies.map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(dir, "stderr.log"), failures.join(""));
    for (const file of credentials) rmSync(file, { force: true });
  }
  const actions = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  if (scenario.inbox) {
    const delivered = replies.flatMap(({ type, message }) =>
      type === "message_start" && message?.customType === "manager-eventloop"
        ? JSON.parse(message.content.split("\n").at(-1))
        : [],
    );
    const turns = replies.filter(({ type }) => type === "agent_start").length;
    actions.push(inboxMetrics(delivered, turns, scenario.inbox));
  }
  const checks = check(scenario, actions);
  const pass = !failure && !checks.missing.length && !checks.forbidden.length;
  return { model, scenario: scenario.id, attempt, pass, ...checks, failure, actions, dir };
}

for (const model of models) {
  for (let attempt = 1; attempt <= repetitions; attempt++) {
    for (const scenario of scenarios) {
      const result = await run(model, scenario, attempt);
      results.push(result);
      process.stderr.write(JSON.stringify(result) + "\n");
    }
  }
}
console.log("| Model | Passed | Total | Rate |\n| --- | ---: | ---: | ---: |");
for (const model of models) {
  const samples = results.filter((result) => result.model === model);
  const passed = samples.filter((result) => result.pass).length;
  console.log(
    `| ${model} | ${passed} | ${samples.length} | ${((100 * passed) / samples.length).toFixed(1)}% |`,
  );
}
if (results.some((result) => result.failure)) process.exitCode = 1;
