#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const dir = import.meta.dirname;
const args = process.argv.slice(2);
if (args.slice(0, 4).join(" ") !== "api --hostname github.com -i") process.exit(2);
const path = args.at(-1);
const options = args.slice(4, -1);
if (
  options.length &&
  (options.length !== 2 || options[0] !== "-H" || !/^If-Modified-Since: .+$/.test(options[1]))
)
  process.exit(2);
const header = options[1];
const modified = header?.slice("If-Modified-Since: ".length);
appendFileSync(dir + "/calls", (modified ? "IMS " : "") + path + "\n");
const routes = JSON.parse(readFileSync(dir + "/routes.json", "utf8"));
const route = routes[path];
if (!route) {
  process.stderr.write("gh: authentication required\n");
  process.exit(1);
}
const headers = route.headers ?? {};
const status = modified && headers["Last-Modified"] === modified ? 304 : route.status;
appendFileSync(dir + "/requests", JSON.stringify({ path, header, status, at: Date.now() }) + "\n");
process.stdout.write(
  "HTTP/2.0 " +
    status +
    "\r\n" +
    Object.entries(headers)
      .map(([k, v]) => k + ": " + v + "\r\n")
      .join("") +
    "\r\n" +
    (status === 200 ? (route.raw ?? JSON.stringify(route.body)) : ""),
);
process.exit(status < 300 ? 0 : 1);
