import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codeIdentity } from "../../mgrd/src/code.ts";

export type Host = {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  node: string;
  installed: string;
  run(file: string, args: string[]): Promise<void>;
  create(file: string, text: string): Promise<boolean>;
  remove(file: string): Promise<void>;
};

type Step = { command: string[]; unless?: string[] };

export type Service = {
  kind: string;
  file: string;
  log: string;
  text: string;
  start: Step[];
  restart: Step[];
};

export const mgrdMain = fileURLToPath(new URL("../../mgrd/src/main.ts", import.meta.url));
const label = "mgrd";

const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unitArgument = (value: string) =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
const windowsArgument = (value: string) => `"${value.replace(/(\\*)$/, "$1$1")}"`;

export function service(host: Host, main = mgrdMain): Service | undefined {
  if (host.platform === "darwin") {
    const file = join(host.home, "Library", "LaunchAgents", `${label}.plist`);
    const log = join(host.home, "Library", "Logs", `${label}.log`);
    const target = `gui/${host.uid}`;
    return {
      kind: "launchd LaunchAgent",
      file,
      log,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(host.node)}</string><string>${xml(main)}</string></array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`,
      start: [
        {
          command: ["launchctl", "bootstrap", target, file],
          unless: ["launchctl", "print", `${target}/${label}`],
        },
        { command: ["launchctl", "kickstart", `${target}/${label}`] },
      ],
      restart: [{ command: ["launchctl", "kickstart", "-k", `${target}/${label}`] }],
    };
  }
  if (host.platform === "linux") {
    return {
      kind: "systemd user unit",
      file: join(host.home, ".config", "systemd", "user", `${label}.service`),
      log: `journalctl --user -u ${label}`,
      text: `[Unit]
Description=mgrd manager event store

[Service]
ExecStart=${unitArgument(host.node)} ${unitArgument(main)}
Restart=always

[Install]
WantedBy=default.target
`,
      start: [
        { command: ["systemctl", "--user", "daemon-reload"] },
        { command: ["systemctl", "--user", "enable", "--now", `${label}.service`] },
      ],
      restart: [{ command: ["systemctl", "--user", "restart", `${label}.service`] }],
    };
  }
  if (host.platform === "win32") {
    const file = join(host.home, ".local", "share", "manager", `${label}-task.xml`);
    return {
      kind: "Task Scheduler task",
      file,
      log: `the History tab of the ${label} task in Task Scheduler`,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xml(host.user)}</UserId></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(host.user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>StopExisting</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>${xml(windowsArgument(host.node))}</Command><Arguments>${xml(windowsArgument(main))}</Arguments></Exec>
  </Actions>
</Task>
`,
      start: [
        {
          command: ["schtasks", "/Create", "/TN", label, "/XML", file],
          unless: ["schtasks", "/Query", "/TN", label],
        },
        { command: ["schtasks", "/Run", "/TN", label] },
      ],
      restart: [{ command: ["schtasks", "/Run", "/TN", label] }],
    };
  }
}

async function succeeds(host: Host, [file, ...args]: string[]) {
  try {
    await host.run(file, args);
    return true;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return false;
  }
}

async function steps(host: Host, list: Step[]) {
  for (const { command, unless } of list) {
    if (unless && (await succeeds(host, unless))) continue;
    const [file, ...args] = command;
    await host.run(file, args);
  }
}

export async function install(host: Host, definition: Service) {
  await host.create(definition.file, definition.text);
  await steps(host, definition.start);
}

export async function restart(host: Host, definition: Service) {
  await steps(host, definition.restart);
}

export function lockFile(host: Host, started: string) {
  return join(
    host.home,
    ".local",
    "share",
    "manager",
    `mgrd-restart-${started.replace(/[^0-9A-Za-z]/g, "")}`,
  );
}

export function stableNode(
  executable = process.execPath,
  path = process.env.PATH ?? "",
  resolve: (file: string) => string = realpathSync,
) {
  let target: string;
  try {
    target = resolve(executable);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return executable;
    throw error;
  }
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, process.platform === "win32" ? "node.exe" : "node");
    try {
      if (candidate !== target && resolve(candidate) === target) return candidate;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return executable;
}

export function systemHost(): Host {
  const domain = process.env.USERDOMAIN;
  const account = userInfo().username;
  return {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    user: domain ? `${domain}\\${account}` : account,
    node: stableNode(),
    installed: codeIdentity(),
    run: (file, args) =>
      new Promise((resolve, reject) => {
        const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], timeout: 30_000 });
        const errors: Buffer[] = [];
        child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
        child.on("error", reject);
        child.on("close", (code) =>
          code === 0
            ? resolve()
            : reject(
                new Error(
                  `${file} ${args.join(" ")} failed: ${Buffer.concat(errors).toString("utf8").trim() || `exit ${code}`}`,
                ),
              ),
        );
      }),
    async create(file, text) {
      await mkdir(dirname(file), { recursive: true });
      try {
        await writeFile(file, text, { flag: "wx" });
        return true;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
        throw error;
      }
    },
    remove: (file) => rm(file, { force: true }),
  };
}
