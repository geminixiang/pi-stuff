import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { request, type RequestOptions } from "node:http";
import { request as secureRequest } from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Transport } from "./mgrd.ts";

function endpoint() {
  let dir = process.env.PI_CODING_AGENT_DIR || "~/.pi/agent";
  if (process.platform === "win32") dir = dir.replaceAll("\\", "/");
  if (dir === "~" || dir.startsWith("~/")) dir = join(homedir(), dir.slice(2));
  else if (/^file:/i.test(dir)) {
    const u = new URL(dir);
    if (
      !dir.startsWith("file://") ||
      (u.host && u.host !== "localhost") ||
      u.search ||
      u.hash ||
      u.pathname.startsWith("//")
    )
      throw Error("invalid local file URL for agent directory");
    dir = fileURLToPath(u);
  }
  const profile = realpathSync.native(resolve(dir));
  const label = "mgrd-" + createHash("sha256").update(profile).digest("hex").slice(0, 32);
  if (process.platform !== "win32")
    return { socketPath: join("/tmp", "mgrd-" + process.geteuid!(), label + ".sock") };
  let bundle: Buffer;
  try {
    bundle = readFileSync(join(profile, "mgrd", "pipe.pem"));
  } catch {
    throw Object.assign(Error("pipe credential unavailable"), { code: "ENOENT" });
  }
  const suffix = createHash("sha256").update(bundle).digest("hex").slice(0, 32);
  return {
    socketPath: "\\\\.\\pipe\\" + label + "-" + suffix,
    protocol: "https:",
    servername: "mgrd.localhost",
    ca: bundle,
    agent: false as const,
    minVersion: "TLSv1.3" as const,
    rejectUnauthorized: true,
  };
}

export function transport(connect: () => RequestOptions): Transport {
  return (method, target, signal, body, extra = {}) =>
    new Promise((resolve, reject) => {
      const options = connect();
      const call = (options.protocol === "https:" ? secureRequest : request)(
        {
          ...options,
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

export const ipc = transport(endpoint);
