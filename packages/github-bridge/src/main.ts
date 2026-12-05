import { homedir } from "node:os";
import { join } from "node:path";
import { port } from "../../mgrd/src/ingress.ts";
import { reportFailure, run } from "./bridge.ts";

const state = join(homedir(), ".local", "share", "manager");
const paths = {
  ingress: `http://127.0.0.1:${port}/events`,
  checkpoint: join(state, "github-bridge-checkpoint"),
  connected: join(state, "github-bridge-connected"),
};

await run(paths).catch((error: unknown) =>
  reportFailure(paths, error instanceof Error ? error.message : String(error)),
);
process.exit(1);
