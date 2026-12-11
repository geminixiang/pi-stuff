import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../packages/mgrd/go/", import.meta.url));
const root = execFileSync("go", ["env", "GOROOT"], { cwd, encoding: "utf8" }).trim();
const bin = join(root, "bin");
const unformatted = execFileSync(join(bin, "gofmt"), ["-l", "."], { cwd, encoding: "utf8" });
if (unformatted) throw new Error("Run gofmt on:\n" + unformatted);

function go(args: string[], env = process.env) {
  console.log("go " + args.join(" "));
  execFileSync(join(bin, "go"), args, { cwd, env, stdio: "inherit" });
}

go(["mod", "tidy", "-diff"]);
go(["vet", "./..."]);
go(["run", "honnef.co/go/tools/cmd/staticcheck@v0.8.2", "./..."]);
if (process.platform === "win32") go(["test", "./..."]);
else go(["test", "-race", "./..."], { ...process.env, CGO_ENABLED: "1" });
go(["run", "golang.org/x/vuln/cmd/govulncheck@v1.11.0", "./..."]);
