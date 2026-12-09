import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function startStore(dir: string) {
  const bin = join(dir, process.platform === "win32" ? "foreground.exe" : "foreground");
  execFileSync("go", [
    "-C",
    fileURLToPath(new URL("../../mgrd/go", import.meta.url)),
    "build",
    "-o",
    bin,
    ".",
  ]);
  const child = spawn(bin, ["contract", dir], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    const [origin] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }),
      closed.then(([code]) => {
        throw Error("mgrd contract exited: " + code);
      }),
    ]);
    return {
      origin,
      async close() {
        child.kill();
        await closed;
      },
    };
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}
