#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const dir = __dirname;
const args = process.argv.slice(2);
if (args.slice(0, 4).join(" ") !== "api --hostname github.com -i") process.exit(2);
const path = args.at(-1);
const modified = args.includes("-H")
  ? args[args.indexOf("-H") + 1].slice("If-Modified-Since: ".length)
  : "";
appendFileSync(dir + "/calls", (modified ? "IMS " : "") + path + "\n");
const routes = JSON.parse(readFileSync(dir + "/routes.json", "utf8"));
const route = routes[path];
if (!route) {
  process.stderr.write("gh: authentication required\n");
  process.exit(1);
}
const headers = route.headers ?? {};
const status = modified && headers["Last-Modified"] === modified ? 304 : route.status;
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
