import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, simpleRepo } from '../support/cli-fixture.mjs';
import { failingGit } from '../support/engine-git.mjs';
import { cleanup, decision, engineGuardrail, git, tempDir, withArchitecture } from '../support/model-fixture.mjs';
import { candidateFiles, candidateRecord } from '../support/learn-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

const FAILED = 'fatal: simulated failure in .';

test('baseline shrink and grow refused while check cannot give a verdict: the notices of the check go to standard error', async () => {
  const id = 'S2-CMD-FAIL';
  const repo = simpleRepo((m) => {
    m.guardrails.push({ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', 'console.error("the cause"); process.exit(3)'] } }, scope: ['src/**'], instead: 'fix the command' });
    m.files[`.square2/fixtures/${id}/bad/src/a.ts`] = 'export {};\n';
    m.files[`.square2/fixtures/${id}/good/src/a.ts`] = 'export {};\n';
  });
  const r = await cli(['baseline', 'shrink'], { cwd: repo.root });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^\[S2-USAGE\] baseline shrink refused while check cannot give a verdict/m);
  assert.match(r.stdout, /^\[S2-ENGINE-FAILED\] guardrail S2-CMD-FAIL: command exited 3 without finding lines — /m);
  assert.ok(r.stderr.split('\n').includes(`guardrail ${id}: the cause`), r.stderr);
});

test('generate: a git that fails while the enforcement block is checked prints its notice on standard error', async () => {
  const repo = simpleRepo((m) => {
    withArchitecture(m);
    m.policy.enforcement_file = 'AGENTS.md';
    m.files['AGENTS.md'] = '# Agents\n\n<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
  });
  const counting = failingGit('diff-index', Number.MAX_SAFE_INTEGER);
  let total;
  try {
    assert.equal((await cli(['generate'], { cwd: repo.root })).code, 0);
    total = counting.calls();
  } finally {
    counting.restore();
  }
  const git = failingGit('diff-index', total - 1);
  try {
    const r = await cli(['generate'], { cwd: repo.root });
    assert.match(r.stdout + r.stderr, /git failed while checking the enforcement block: it exited 128/);
    assert.ok(r.stderr.split('\n').includes(`git (checking the enforcement block): ${FAILED}`), r.stderr);
  } finally {
    git.restore();
  }
});

test('ledger: a git that fails while the ledger is read prints its notice on standard error', async () => {
  const repo = simpleRepo((m) => {
    m.guardrails.push(builtin('ARCH-LEDGER'));
    m.files['.square2/ledger/defects.jsonl'] = `${JSON.stringify({ id: 1, introducing: 'abcdef1', fix: 'abcdef2', class: 'tests', caught_by: [], correction: 'test', summary: 'defect 1' })}\n`;
  });
  const git = failingGit('diff-index', 1);
  try {
    const r = await cli(['ledger'], { cwd: repo.root });
    assert.match(r.stdout + r.stderr, /git failed while checking the ledger: it exited 128/);
    assert.ok(r.stderr.split('\n').includes(`git (checking the ledger): ${FAILED}`), r.stderr);
  } finally {
    git.restore();
  }
});

/**
 * @param {{ code: number, stdout: string, stderr: string }} r
 */
function assertModelNotice(r) {
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /\. cannot be read by git \(git ls-files exited 128\)/);
  const notices = r.stderr.split('\n').filter((l) => l.startsWith('git (reading the model): '));
  assert.ok(notices.some((l) => l.includes('index')), r.stderr);
}

test('replay with a broken index: the model line, and what git printed as a notice', async () => {
  const repo = simpleRepo();
  writeFileSync(join(repo.root, '.git/index'), 'garbage');
  assertModelNotice(await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', 'HEAD'], { cwd: repo.root }));
});

test('a replay of a candidate with a broken index: the model line, and what git printed as a notice', async () => {
  const repo = simpleRepo();
  const files = candidateFiles(candidateRecord());
  writeFileSync(join(repo.root, '.git/index'), 'garbage');
  assertModelNotice(await cli(['replay', '--candidate', files.file, '--fixtures', files.fixtures, '--commit', 'HEAD'], { cwd: repo.root }));
});

test('impact with a broken index: the model line, and what git printed as a notice', async () => {
  const repo = simpleRepo();
  writeFileSync(join(repo.root, '.git/index'), 'garbage');
  assertModelNotice(await cli(['impact', '--base', 'HEAD'], { cwd: repo.root }));
});

test('a report that cannot be cached in the git directory of a linked worktree: the notice holds no absolute path', async () => {
  const repo = simpleRepo();
  const worktree = join(tempDir('square2-linked-'), 'wt');
  git(repo.root, ['worktree', 'add', '-q', '--detach', worktree, 'HEAD']);
  const gitDir = git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir']).trim();
  writeFileSync(join(gitDir, 'square2-reports'), 'not a directory\n');
  const r = await cli(['check', '--cache-report'], { cwd: worktree });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const notice = r.stderr.split('\n').find((l) => l.startsWith('notice: [S2-TOOL] report not cached: '));
  assert.ok(notice, r.stderr);
  assert.ok(!notice.includes(repo.root) && !notice.includes(worktree), notice);
  assert.match(notice, /report not cached: <tmp>\/\S+\/\.git\/worktrees\/wt\/square2-reports is no directory — /);
});
