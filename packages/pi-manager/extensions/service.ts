import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type Host = {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  run(file: string, args: string[]): Promise<string>;
  create(file: string, text: string): Promise<void>;
};
type Step = { command: string[]; unless?: string[] };
export type Service = { kind: string; file: string; log: string; text: string; start: Step[] };
const source = fileURLToPath(new URL("../../mgrd/go", import.meta.url));
const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unitArgument = (value: string) =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
const ps = (value: string) => "'" + value.replaceAll("'", "''") + "'";

export function service(
  host: Host,
  main: string,
  profile: string,
  label: string,
): Service | undefined {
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
  <array><string>${xml(main)}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict><key>PI_CODING_AGENT_DIR</key><string>${xml(profile)}</string></dict>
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
Environment=${unitArgument("PI_CODING_AGENT_DIR=" + profile).replaceAll("$$", "$")}
ExecStart=${unitArgument(main)} serve
Restart=always

[Install]
WantedBy=default.target
`,
      start: [
        { command: ["systemctl", "--user", "daemon-reload"] },
        { command: ["systemctl", "--user", "enable", "--now", `${label}.service`] },
      ],
    };
  }
  if (host.platform === "win32") {
    const file = join(profile, "mgrd", `${label}-task.xml`);
    const script = `$env:PI_CODING_AGENT_DIR = ${ps(profile)}; while ($true) { & ${ps(main)} serve; Start-Sleep -Seconds 5 }`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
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
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>powershell.exe</Command><Arguments>-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}</Arguments></Exec>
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
    try {
      await host.run(file, args);
    } catch (error) {
      if (!unless || !(await succeeds(host, unless))) throw error;
    }
  }
}

export async function install(host: Host, definition: Service) {
  await host.create(definition.file, definition.text);
  await steps(host, definition.start);
}

export async function prepareService(host: Host, profile: string) {
  if (!["win32", "darwin", "linux"].includes(host.platform))
    throw Error("Cannot install mgrd on " + host.platform);
  const bin = join(profile, "mgrd", "bin", host.platform === "win32" ? "mgrd.exe" : "mgrd");
  await mkdir(dirname(bin), { recursive: true, mode: 0o700 });
  let label: string;
  try {
    label = await host.run(bin, ["service-name"]);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    try {
      await host.run("go", ["-C", source, "build", "-trimpath", "-o", bin, "."]);
    } catch (cause) {
      throw Error(
        "mgrd has not started. Could not build it. Install the Go toolchain specified in go.mod, or place a trusted executable built for this OS and architecture at " +
          bin +
          ": " +
          String(cause),
      );
    }
    label = await host.run(bin, ["service-name"]);
  }
  label = label.trim();
  if (!/^mgrd-[0-9a-f]{32}$/.test(label)) throw Error("Invalid mgrd service name");
  return service(host, bin, profile, label)!;
}
export function systemHost(): Host {
  const user = userInfo().username;
  return {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    user: process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" + user : user,
    async run(file, args) {
      return (
        await promisify(execFile)(file, args, {
          timeout: file === "go" ? 300000 : 30000,
          windowsHide: true,
        })
      ).stdout;
    },
    async create(file, text) {
      await mkdir(dirname(file), { recursive: true });
      try {
        await writeFile(file, text, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
    },
  };
}
