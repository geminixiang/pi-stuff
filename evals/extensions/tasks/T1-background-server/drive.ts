import { existsSync } from "node:fs";
import { join } from "node:path";

export async function drive(ctx) {
	await ctx.callTool("bash_bg", { command: "node server.ts", label: "server" });
	await ctx.waitFor(() => existsSync(join(ctx.workspace, "ready")), 8_000, "server ready file");
	const started = await ctx.callTool("bash_bg", { command: "node test.ts", label: "tests" });
	await ctx.waitForJobDigest(started.details?.id, 15_000);
}
