import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const watcher = fileURLToPath(new URL("../scripts/gh-notif-watch.sh", import.meta.url));

void test("dry run routes GitHub reasons, verifies direct human mentions, and retains the seen format", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-notif-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "seen");
  const seen = "old|2026-01-01T00:00:00Z\n";
  await writeFile(state, seen);
  const fake = join(dir, "gh");
  await writeFile(
    fake,
    `#!/usr/bin/env node
const path = process.argv.at(-1);
const reply = (body) => process.stdout.write('HTTP/2.0 200 OK\\r\\nX-Poll-Interval: 83\\r\\nLast-Modified: Thu, 01 Jan 2026 12:00:00 GMT\\r\\n\\r\\n' + JSON.stringify(body));
if (path === '/user') reply({ login: 'sample-user' });
else if (path.startsWith('/comments/')) {
  const n = path.split('/').at(-1);
  reply({ user: { login: n === 'bot' ? 'helper[bot]' : 'sample-human' }, body: n === 'agent' ? 'agent-drafted reminder for @sample-user' : 'Hi @sample-user' });
} else {
  if (!path.includes('participating=true')) process.exit(9);
  if (path.includes('per_page=1&') || !path.includes('per_page=100')) reply([]);
  else {
    if (!path.includes('since=')) process.exit(10);
    const item = (id, reason, updated = '2026-01-01T12:00:00Z') => ({ id, reason, updated_at: updated, repository: { full_name: 'example/project' }, subject: { title: id, type: 'PullRequest', latest_comment_url: 'https://api.github.com/comments/' + id } });
    reply([item('request', 'review_requested'), item('assign', 'assign'), item('human', 'mention'), item('bot', 'mention'), item('agent', 'mention'), item('comment', 'comment'), item('self', 'author'), item('old', 'assign', '2026-01-01T00:00:00Z')]);
  }
}
`,
    { mode: 0o700 },
  );
  const { stdout } = await exec(watcher, ["--dry-run"], {
    env: {
      ...process.env,
      GH_NOTIF_STATE: state,
      PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    },
  });
  assert.match(stdout, /^GH-NOTIF urgent .*\[review_requested\].*request$/m);
  assert.match(stdout, /^GH-NOTIF urgent .*\[assign\].*assign$/m);
  assert.match(stdout, /^GH-NOTIF urgent .*\[mention\].*human$/m);
  assert.match(stdout, /^GH-NOTIF digest .*\[mention\].*bot$/m);
  assert.match(stdout, /^GH-NOTIF digest .*\[mention\].*agent$/m);
  assert.match(stdout, /^GH-NOTIF digest .*\[comment\].*comment$/m);
  assert.doesNotMatch(stdout, /\[author\]|PullRequest old/);
  assert.match(stdout, /status=200 interval=83s notices=6 \(seen file unchanged\)/);
  assert.equal(await readFile(state, "utf8"), seen);
});
