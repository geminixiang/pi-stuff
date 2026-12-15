import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const [dir, ms] = process.argv.slice(2);
const lock = new DatabaseSync(join(dir, "registry-lock.sqlite"));
lock.exec("BEGIN IMMEDIATE");
process.send!("locked");
setTimeout(() => { lock.close(); process.disconnect(); }, Number(ms));
