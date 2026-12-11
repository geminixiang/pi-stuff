import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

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

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

function removeOwnedLock(path: string, owner: { dev: number; ino: number }) {
  try {
    const current = lstatSync(path);
    if (current.dev === owner.dev && current.ino === owner.ino) unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function reclaimLock(path: string, machine: string) {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    const [host, pid] = readFileSync(fd, "utf8").trimEnd().split("\n");
    if (!/^\d+$/.test(pid ?? "")) {
      if (!file.size && Date.now() - file.mtimeMs > 310_000) removeOwnedLock(path, file);
      return;
    }
    if (host !== machine) return pid;
    const owner = Number(pid);
    if (!Number.isSafeInteger(owner) || owner <= 0 || owner > 0x7fffffff) return;
    try {
      process.kill(owner, 0);
    } catch (error) {
      if (hasCode(error, "ESRCH")) {
        removeOwnedLock(path, file);
        return;
      }
      if (!hasCode(error, "EPERM")) throw error;
    }
    return pid;
  } finally {
    closeSync(fd);
  }
}

async function buildLock(path: string) {
  const machine = hostname();
  const end = Date.now() + 310_000;
  while (true) {
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const pid = reclaimLock(path, machine);
      if (Date.now() >= end)
        return `Timed out waiting for the mgrd build lock at ${path} (holder PID: ${pid ?? "unknown"}).`;
      await delay(100);
      continue;
    }
    const stat = fstatSync(fd);
    try {
      writeFileSync(fd, `${machine}\n${process.pid}\n`);
    } catch (error) {
      removeOwnedLock(path, stat);
      throw error;
    } finally {
      closeSync(fd);
    }
    return () => removeOwnedLock(path, stat);
  }
}

export async function sourceHash(dir = source) {
  const hash = createHash("sha256");
  async function visit(relative: string) {
    const entries = await readdir(join(dir, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !entry.name.startsWith(".")) await visit(path);
      if (
        entry.isFile() &&
        ((entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) ||
          entry.name === "go.mod" ||
          entry.name === "go.sum")
      ) {
        const content = await readFile(join(dir, path));
        hash.update(JSON.stringify([path, content.length])).update(content);
      }
    }
  }
  await visit("");
  return hash.digest("hex");
}

export async function prepareService(host: Host, profile: string, running = false) {
  if (!["win32", "darwin", "linux"].includes(host.platform))
    throw Error("Cannot install mgrd on " + host.platform);
  const bin = join(profile, "mgrd", "bin", host.platform === "win32" ? "mgrd.exe" : "mgrd");
  await mkdir(dirname(bin), { recursive: true, mode: 0o700 });
  const lock = await buildLock(`${bin}.lock`);
  let behind: string | undefined;
  async function prepared(behind: string | undefined) {
    if (running) return { behind };
    const label = (await host.run(bin, ["service-name"])).trim();
    if (!/^mgrd-[0-9a-f]{32}$/.test(label)) throw Error("Invalid mgrd service name");
    return { behind, definition: service(host, bin, profile, label)! };
  }
  try {
    const exists = await stat(bin).then(
      (file) => file.isFile(),
      (error: unknown) => {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      },
    );
    if (typeof lock === "string") {
      if (!exists) throw Error(lock);
      return await prepared(lock);
    }
    const stamp = `${bin}.source-sha256`;
    const previous = await readFile(stamp, "utf8").catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    const current = await sourceHash();
    if (!exists || previous !== current) {
      const temporary = `${bin}.${randomUUID()}.tmp`;
      const temporaryStamp = `${temporary}.sha256`;
      const backup = `${temporary}.previous`;
      let preserveBackup = false;
      let usable = exists;
      try {
        await host.run("go", ["-C", source, "build", "-trimpath", "-o", temporary, "."]);
        if ((await sourceHash()) !== current) throw Error("mgrd source changed during the build");
        await writeFile(temporaryStamp, current, { flag: "wx", mode: 0o600 });
        if (exists) await link(bin, backup);
        await rename(temporary, bin);
        usable = true;
        try {
          await rename(temporaryStamp, stamp);
        } catch (error) {
          if (exists) {
            preserveBackup = true;
            await rename(backup, bin);
            preserveBackup = false;
          }
          throw error;
        }
      } catch (error) {
        const reason =
          hasCode(error, "ENOENT") &&
          error instanceof Error &&
          "path" in error &&
          error.path === "go"
            ? "Install the Go toolchain specified in go.mod."
            : String(error);
        if (preserveBackup)
          throw Error(`Could not restore the previous mgrd executable; it is saved at ${backup}`, {
            cause: error,
          });
        if (!usable)
          throw Error(
            `mgrd has not started. Install the Go toolchain specified in go.mod or place a trusted executable at ${bin}. ${reason}`,
          );
        behind = reason;
      } finally {
        await Promise.all(
          [temporary, temporaryStamp, ...(!preserveBackup ? [backup] : [])].map((path) =>
            rm(path, { force: true }),
          ),
        );
      }
    }
    return await prepared(behind);
  } finally {
    if (typeof lock === "function") lock();
  }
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
