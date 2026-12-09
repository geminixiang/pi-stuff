import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { request, type RequestOptions } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Transport } from "./mgrd.ts";

function endpoint() {
  let dir = process.env.PI_CODING_AGENT_DIR || "~/.pi/agent";
  if (process.platform === "win32") dir = dir.replaceAll("\\", "/");
  if (dir === "~" || dir.startsWith("~/")) dir = join(homedir(), dir.slice(2));
  else if (dir.startsWith("file://")) dir = fileURLToPath(dir);
  const profile = realpathSync.native(resolve(dir));
  const label = "mgrd-" + createHash("sha256").update(profile).digest("hex").slice(0, 32);
  return process.platform === "win32"
    ? "\\\\.\\pipe\\" + label
    : join("/tmp", "mgrd-" + process.geteuid!(), label + ".sock");
}

export function transport(connect: () => RequestOptions): Transport {
  return (method, target, signal, body, extra = {}) =>
    new Promise((resolve, reject) => {
      const call = request(
        {
          ...connect(),
          method,
          path: target,
          signal,
          headers: {
            ...extra,
            ...(body && {
              "Content-Type":
                target === "/events" ? "application/cloudevents+json" : "application/json",
            }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          response.on("error", reject);
        },
      );
      call.on("error", reject);
      call.end(body);
    });
}

export const ipc = transport(() => ({ socketPath: endpoint() }));
