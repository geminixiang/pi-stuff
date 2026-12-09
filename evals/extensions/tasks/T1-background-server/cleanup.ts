import { killRecordedJobs } from "../../harness/sandbox.ts";

export async function cleanup(ctx) {
	killRecordedJobs(ctx.paths.bgDir);
}
