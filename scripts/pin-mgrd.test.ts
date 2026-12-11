import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sourceHash } from "../packages/pi-manager/extensions/service.ts";

test("promote only the published bytes onto the inspected main revision", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pin-mgrd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seed = join(root, "seed"),
    runner = join(root, "runner"),
    remote = join(root, "origin.git");
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", "file://" + remote, seed);
  git(seed, "config", "user.name", "Fixture");
  git(seed, "config", "user.email", "fixture@example.invalid");
  const file = "packages/mgrd/releases.json",
    go = join(seed, "packages/mgrd/go");
  const ext = join(seed, "packages/pi-manager/extensions");
  mkdirSync(go, { recursive: true });
  mkdirSync(ext, { recursive: true });
  for (const name of ["service.ts", "release.ts"])
    copyFileSync(
      new URL("../packages/pi-manager/extensions/" + name, import.meta.url),
      join(ext, name),
    );
  writeFileSync(join(go, "main.go"), "package main\n");
  writeFileSync(join(seed, file), "{}\n");
  const push = () => {
    git(seed, "add", ".");
    git(seed, "commit", "-m", "fixture");
    git(seed, "push", "origin", "main");
    return git(seed, "rev-parse", "HEAD");
  };
  const revision = push();
  git(root, "clone", "file://" + remote, runner);
  const source = await sourceHash(go),
    prefix = `mgrd-${source.slice(0, 12)}-`,
    tag = prefix + "12.1";
  const manifest = join(root, "releases.json"),
    map = { [source]: { tag, commit: revision, go: "go1.27.5" } };
  const bytes = JSON.stringify(map) + "\n";
  writeFileSync(manifest, bytes);
  const requests = join(root, "requests");
  writeFileSync(requests, "");
  writeFileSync(
    join(root, "gh"),
    `#!/usr/bin/env node\nconst fs=require('node:fs'),cp=require('node:child_process'); const {REQUESTS,SEED,RACE}=process.env;
    fs.appendFileSync(REQUESTS, JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8'))) + '\\n');
    if(RACE && !fs.existsSync(RACE)){fs.writeFileSync(RACE,'');fs.writeFileSync(SEED+'/other','concurrent');for(const args of [['add','other'],['commit','-m','concurrent'],['push','origin','main']])cp.execFileSync('git',args,{cwd:SEED,stdio:'ignore'});process.exit(1)}
    if(process.env.DENY)process.exit(1);
  `,
    { mode: 0o755 },
  );
  const run = (ref = "refs/heads/main", extra = {}) =>
    spawnSync("bash", [fileURLToPath(new URL("pin-mgrd.sh", import.meta.url)), manifest], {
      cwd: runner,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: root + ":" + process.env.PATH,
        GITHUB_SHA: revision,
        TAG: tag,
        GITHUB_REPOSITORY: "test/repo",
        GITHUB_REF: ref,
        SEED: seed,
        REQUESTS: requests,
        ...extra,
      },
    });
  const ok = (...args: Parameters<typeof run>) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  assert.match(ok("refs/heads/preview"), /Preview only/);
  assert.equal(readFileSync(requests, "utf8"), "");
  assert.match(ok(undefined, { RACE: join(root, "once") }), /recomputing/);
  const sent = readFileSync(requests, "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s).variables.input);
  assert.deepEqual(
    sent.map((s) => s.expectedHeadOid),
    [revision, git(seed, "rev-parse", "HEAD")],
  );
  for (const { branch, fileChanges } of sent) {
    assert.deepEqual(branch, { repositoryNameWithOwner: "test/repo", branchName: "main" });
    assert.deepEqual(fileChanges, {
      additions: [{ path: file, contents: Buffer.from(bytes).toString("base64") }],
    });
  }
  assert.notEqual(run(undefined, { DENY: "1" }).status, 0);
  writeFileSync(requests, "");
  writeFileSync(join(seed, file), bytes);
  push();
  assert.match(ok(), /Already pinned/);
  for (const [suffix, compiler] of [
    ["13.1", "go1.27.5"],
    ["11.1", "go1.27.6"],
  ]) {
    writeFileSync(
      join(seed, file),
      JSON.stringify({ [source]: { ...map[source], tag: prefix + suffix, go: compiler } }),
    );
    push();
    assert.match(ok(), /already pins/);
  }
  writeFileSync(join(go, "main.go"), "package changed\n");
  push();
  assert.match(ok(), /expects .* not/);
  assert.equal(readFileSync(requests, "utf8"), "");
});
