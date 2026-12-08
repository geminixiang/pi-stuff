import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Host = {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  node: string;
  run(file: string, args: string[]): Promise<void>;
  create(file: string, text: string): Promise<boolean>;
  modified(dir: string): Promise<number>;
};

type Step = { command: string[]; mayFail?: true };

export type Service = {
  kind: string;
  file: string;
  text: string;
  start: Step[];
  restart: Step[];
};

export const mgrdMain = fileURLToPath(new URL("../../mgrd/src/main.ts", import.meta.url));
const label = "mgrd";

const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const quoted = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function service(host: Host, main = mgrdMain): Service | undefined {
  if (host.platform === "darwin") {
    const file = join(host.home, "Library", "LaunchAgents", `${label}.plist`);
    const target = `gui/${host.uid}`;
    return {
      kind: "launchd LaunchAgent",
      file,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(host.node)}</string><string>${xml(main)}</string></array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${xml(join(host.home, "Library", "Logs", `${label}.log`))}</string>
</dict>
</plist>
`,
      start: [
        { command: ["launchctl", "bootstrap", target, file], mayFail: true },
        { command: ["launchctl", "kickstart", `${target}/${label}`] },
      ],
      restart: [{ command: ["launchctl", "kickstart", "-k", `${target}/${label}`] }],
    };
  }
  if (host.platform === "linux") {
    const file = join(host.home, ".config", "systemd", "user", `${label}.service`);
    return {
      kind: "systemd user unit",
      file,
      text: `[Unit]
Description=mgrd manager event store

[Service]
ExecStart=${quoted(host.node)} ${quoted(main)}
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
      text: `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions><Exec><Command>${xml(host.node)}</Command><Arguments>${xml(quoted(main))}</Arguments></Exec></Actions>
</Task>
`,
      start: [
        { command: ["schtasks", "/Create", "/TN", label, "/XML", file], mayFail: true },
        { command: ["schtasks", "/Run", "/TN", label] },
      ],
      restart: [
        { command: ["schtasks", "/End", "/TN", label], mayFail: true },
        { command: ["schtasks", "/Run", "/TN", label] },
      ],
    };
  }
}

async function steps(host: Host, list: Step[]) {
  for (const { command, mayFail } of list) {
    const [file, ...args] = command;
    try {
      await host.run(file, args);
    } catch (error) {
      if (!mayFail || !(error instanceof Error)) throw error;
    }
  }
}

export async function install(host: Host, definition: Service) {
  const created = await host.create(definition.file, definition.text);
  await steps(host, definition.start);
  return created;
}

export async function restart(host: Host, definition: Service) {
  await steps(host, definition.restart);
}

export async function stale(host: Host, running: { started: string; source: string }) {
  return (await host.modified(running.source)) > Date.parse(running.started);
}

export function systemHost(): Host {
  return {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    node: process.execPath,
    run: (file, args) =>
      new Promise((resolve, reject) =>
        execFile(file, args, { timeout: 30_000 }, (error, _stdout, stderr) =>
          error
            ? reject(new Error(`${file} ${args.join(" ")}: ${stderr.trim() || error.message}`))
            : resolve(),
        ),
      ),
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
    async modified(dir) {
      const times = await Promise.all(
        (await readdir(dir)).map(async (name) => (await stat(join(dir, name))).mtimeMs),
      );
      return Math.max(0, ...times);
    },
  };
}
