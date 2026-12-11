import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

export function offline() {
  return /^(1|yes|true)$/i.test(process.env.PI_OFFLINE ?? "");
}

export async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function release(source: string, platform: string) {
  const pins = JSON.parse(
    await readFile(new URL("../../mgrd/releases.json", import.meta.url), "utf8"),
  );
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const name = `mgrd-${platform === "win32" ? "windows" : platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
  const pin = pins[source];
  if (!pin || !Object.hasOwn(pin.sha256, name)) return;
  const sha = pin.sha256[name];
  if (
    typeof sha !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha) ||
    typeof pin.tag !== "string" ||
    !/^mgrd-[a-zA-Z0-9.-]+$/.test(pin.tag)
  )
    throw Error("Invalid mgrd release pin");
  return {
    sha,
    url: `https://github.com/geminixiang/pi-stuff/releases/download/${pin.tag}/${name}`,
  };
}

export class DownloadUnavailable extends Error {}

export async function download(url: string, sha: string, path: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45000) }).catch((error) => {
    throw new DownloadUnavailable(`Could not fetch ${url}: ${error}`);
  });
  if (!response.ok || !response.body)
    throw new DownloadUnavailable(`Could not fetch ${url}: HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  if ((await digest(path)) !== sha)
    throw Error("Downloaded mgrd does not match the checkout SHA-256; refusing to execute it");
  await chmod(path, 0o700);
}
