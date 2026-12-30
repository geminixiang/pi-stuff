// The suite opts into shared skills explicitly. Standalone packages keep their own skills.
// Usage: node scripts/suite-manifest.ts [--write]
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const rootPkgPath = join(root, "package.json");
const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
const kinds = ["extensions", "skills", "prompts", "themes"];

const shared = [
  "archify", "code-review", "codebase-design", "design-principles", "diagnosing-bugs", "ego-browser",
  "empirical-research", "evidence-chain", "gh", "github-writing", "macos-disk-cleanup", "project-goals", "research",
  "security-audit", "swiftui-pro", "tdd", "technology-judgment", "uv",
  "write-as-me",
].map((name) => [name, `./skills/${name}`]);
shared.push(["manager-workflow", "./packages/pi-manager/skills/manager-workflow"]);
const skills = shared.map(([name, dir]) => {
  const source = readFileSync(join(root, dir, "SKILL.md"), "utf8");
  if (!source.split("\n").includes(`name: ${name}`)) throw Error(`Wrong skill name in ${dir}`);
  return dir;
});
const optional = new Set(["pi-agent-team", "pi-packyapi", "pi-simplify"]);
const external = Object.keys(rootPkg.dependencies ?? {}).map((name) => `node_modules/${name}`);
const expected = { extensions: [], skills, prompts: [], themes: [] };
const bundled = readdirSync(join(root, "packages")).sort().filter((name) => !optional.has(name)).map((name) => `packages/${name}`);
for (const dir of [...bundled, ...external]) {
  const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  for (const kind of kinds) {
    if (kind === "skills") continue;
    for (const entry of pkg.pi?.[kind] ?? []) {
      expected[kind].push(`./${dir}/${entry.replace(/^\.\//, "")}`);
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
  console.error("root pi manifest is out of date; run: node scripts/suite-manifest.ts --write");
  process.exit(1);
} else {
  console.log(`root pi manifest covers ${manifest.extensions?.length ?? 0} extensions and ${manifest.skills?.length ?? 0} skill roots`);
}
