// Keeps the root `pi` manifest equal to the union of every workspace package's
// manifest, so `pi install git:github.com/geminixiang/pi-stuff` installs the whole suite.
// Usage: node scripts/suite-manifest.mjs [--write]
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const rootPkgPath = join(root, "package.json");
const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
const kinds = ["extensions", "skills", "prompts", "themes"];

const expected = { extensions: [], skills: ["./skills"], prompts: [], themes: [] };
for (const dir of readdirSync(join(root, "packages")).sort()) {
  const pkg = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
  for (const kind of kinds) {
    for (const entry of pkg.pi?.[kind] ?? []) {
      expected[kind].push(`./packages/${dir}/${entry.replace(/^\.\//, "")}`);
    }
  }
}
const manifest = Object.fromEntries(kinds.filter((kind) => expected[kind].length).map((kind) => [kind, expected[kind]]));

const native = [];
const seen = new Set();
const visit = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  if (/\.[cm]js$/.test(file)) native.push(file.slice(root.length));
  if (!/\.[cm]?[jt]s$/.test(file)) return;
  const source = readFileSync(file, "utf8");
  for (const [, spec] of source.matchAll(/(?:from|import\s*\(?)\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = resolve(dirname(file), spec);
    if (existsSync(target) && statSync(target).isFile()) visit(target);
  }
};
for (const entry of manifest.extensions ?? []) {
  const path = join(root, entry);
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) visit(join(path, name));
  } else visit(path);
}
if (native.length) {
  console.error(`extensions must not load native ES modules, which /reload does not refresh: ${native.join(", ")}`);
  process.exit(1);
}

if (process.argv.includes("--write")) {
  rootPkg.pi = manifest;
  writeFileSync(rootPkgPath, `${JSON.stringify(rootPkg, null, 2)}\n`);
  console.log("root pi manifest updated");
} else if (JSON.stringify(rootPkg.pi) !== JSON.stringify(manifest)) {
  console.error("root pi manifest is out of date; run: node scripts/suite-manifest.mjs --write");
  process.exit(1);
} else {
  console.log(`root pi manifest covers ${manifest.extensions?.length ?? 0} extensions and ${manifest.skills?.length ?? 0} skill roots`);
}
