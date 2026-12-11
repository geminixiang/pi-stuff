import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { http, refused } from "@geminixiang/pi-eventloop/mgrd";
import { profileDir } from "@geminixiang/pi-eventloop/ipc";
import { digest, release } from "./release.ts";
import { prepareLocked, sourceHash, systemHost, withServiceLock } from "./service.ts";
import { terminalEntry } from "./terminal.ts";

type Setup = {
  target: string;
  code?: string;
  identity?: string;
  entry?: string;
  message?: string;
  failed?: number;
};
async function state(path: string): Promise<Setup | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof SyntaxError))
      throw err;
  }
}
async function save(path: string, record: Setup) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
async function identity(path: string) {
  const s = await stat(path, { bigint: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  });
  return s ? `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}` : undefined;
}
async function active() {
  try {
    const res = await http("GET", "/", AbortSignal.timeout(2000));
    if (res.status !== 200) throw Error(`mgrd answered ${res.status}`);
    const code = JSON.parse(res.body).code;
    if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code))
      throw Error("Unexpected mgrd status");
    return code;
  } catch (err) {
    if (!refused(err)) throw err;
  }
}

async function setup(retry: boolean, notify: (text: string, warning?: boolean) => void) {
  const host = systemHost();
  const profile = await realpath(profileDir());
  const current = await sourceHash();
  const pin = await release(current, host.platform);
  const target = `${current}:${pin?.sha ?? "local"}`;
  const path = join(profile, "mgrd", "first-load.json");
  const bin = join(profile, "mgrd", "bin", host.platform === "win32" ? "mgrd.exe" : "mgrd");
  const coolingDown = (s?: Setup) =>
    s?.target === target && s.failed && !retry && Date.now() - s.failed < 60000;
  const healthy = async (s?: Setup) =>
    s?.target === target &&
    !s.failed &&
    s.code &&
    s.identity &&
    (await identity(bin)) === s.identity &&
    (await active()) === s.code;
  const cached = await state(path);
  if (
    coolingDown(cached) ||
    (cached?.entry && (await identity(cached.entry)) && (await healthy(cached)))
  )
    return;
  await withServiceLock(host, profile, async (binary, timeout) => {
    const before = await state(path);
    if (coolingDown(before)) return;
    if (timeout) throw Error(timeout);
    if (before && (await healthy(before))) {
      if (before.entry && (await identity(before.entry))) return;
      const cli = await terminalEntry(bin, profile);
      const message = cli.warning ?? `mgrd is running. Terminal command: ${cli.entry}`;
      if (cli.entry !== before.entry || message !== before.message) {
        await save(path, { ...before, entry: cli.entry, message });
        if (cli.warning && before.entry) notify(message, true);
      }
      return;
    }
    try {
      const { behind } = await prepareLocked(host, binary, false);
      if (behind) throw Error(`Installed mgrd was retained. ${behind}`);
      const code = await digest(binary);
      const online = await active();
      if (!online) await host.run(binary, ["service", "enable", "daemon"]);
      else if (online !== code) {
        const until = Date.now() + 20000;
        while ((await active()) !== code && Date.now() < until) await delay(250);
      }
      const status = JSON.parse(await host.run(binary, ["get", "/"]));
      if (status.code !== code)
        throw Error(
          `The running mgrd has not switched to the installed executable (${binary}). Restart the profile service and retry.`,
        );
      const cli = await terminalEntry(binary, profile);
      const local = pin && code !== pin.sha;
      const message =
        (local ? "Using a local Go build; the pinned download was unavailable. " : "") +
        (cli.warning ?? `mgrd is running. Terminal command: ${cli.entry}`);
      await save(path, {
        target,
        code,
        failed: local ? Date.now() : undefined,
        identity: await identity(binary),
        entry: cli.entry,
        message,
      });
      if (before?.message !== message || before.target !== target) notify(message, !!cli.warning);
    } catch (err) {
      const message = `mgrd setup: ${err instanceof Error ? err.message : String(err)}. After correcting this, run /reload.`;
      await save(path, { target, failed: Date.now(), message });
      if (before?.message !== message || before.target !== target || retry) notify(message, true);
    }
  });
}

export default function (pi: ExtensionAPI) {
  function notify(ctx: ExtensionContext, message: string, warning = false) {
    if (ctx.hasUI) ctx.ui.notify(message, warning ? "warning" : "info");
    else process.stderr.write(message + "\n");
  }
  pi.registerCommand("mgrd", {
    description: "Show this profile's mgrd status",
    handler: async (_args, ctx) => {
      try {
        notify(ctx, `mgrd: ${(await active()) ?? "not running"}`);
      } catch (err) {
        notify(ctx, String(err), true);
      }
    },
  });
  let pending: Promise<void> | undefined;
  pi.on("session_start", async (event, ctx) => {
    const info = pi.getCommands().find((c) => c.name === "mgrd")?.sourceInfo;
    if (
      info?.scope !== "user" ||
      info.origin !== "package" ||
      (await realpath(info.path)) !== (await realpath(fileURLToPath(import.meta.url)))
    )
      return;
    pending ??= setup(event.reason === "reload", (msg, warn) => notify(ctx, msg, warn))
      .catch((err) => notify(ctx, `mgrd setup: ${err}. Run /reload to retry.`, true))
      .finally(() => {
        pending = undefined;
      });
  });
  pi.on("session_shutdown", () => pending);
}
