import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TODAY, cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { headOf } from '../support/judge-fixture.mjs';

after(cleanup);

const CHILD = fileURLToPath(new URL('../support/judge-child.mjs', import.meta.url));

/**
 * @param {string} reported the version text the fake git prints
 * @returns {string} a directory with node and a git that reports that version and otherwise runs the real git
 */
function pathWithGit(reported) {
  const bin = join(tempDir('square2-judge-git-'), 'bin');
  mkdirSync(bin);
  const which = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  const real = realpathSync(which.stdout.trim());
  const script = `#!/bin/sh\nfor a in "$@"; do last="$a"; done\nif [ "$last" = version ]; then echo '${reported}'; exit 0; fi\nexec '${real}' "$@"\n`;
  writeFileSync(join(bin, 'git'), script);
  chmodSync(join(bin, 'git'), 0o755);
  symlinkSync(process.execPath, join(bin, 'node'));
  return bin;
}

/**
 * @param {string} reported
 * @returns {import('../../src/judge/index.mjs').JudgeResult}
 */
function judgeWithGit(reported) {
  const repo = createRepo();
  const base = headOf(repo);
  const home = tempDir('square2-judge-home-');
  const r = spawnSync(process.execPath, [CHILD, JSON.stringify({ root: repo.root, base, today: TODAY })], { encoding: 'utf8', env: { PATH: pathWithGit(reported), HOME: home }, cwd: home });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a git older than 2.40 is [S2-TOOL], also one older than 2.38', () => {
  const old = judgeWithGit('git version 2.37.1');
  assert.equal(old.exitCode, 2, old.stderr);
  assert.match(old.stderr, /^\[S2-TOOL\] git 2\.37\.1 cannot merge without a work tree .* — Instead: install git 2\.40 or later$/m);
  const current = judgeWithGit('git version 2.40.0');
  assert.equal(current.exitCode, 0, current.stderr);
});

test('a git older than 2.40 is [S2-TOOL]: the merge takes its attributes from the tree of the base', () => {
  const old = judgeWithGit('git version 2.39.5');
  assert.equal(old.exitCode, 2, old.stderr);
  assert.match(old.stderr, /^\[S2-TOOL\] git 2\.39\.5 cannot merge without a work tree .*--attr-source needs git 2\.40 or later\) — Instead: install git 2\.40 or later$/m);
  assert.deepEqual(old.diagnostics, old.stderr.trim().split('\n'));
  const current = judgeWithGit('git version 2.40.0');
  assert.equal(current.exitCode, 0, current.stderr);
});

/**
 * @param {string} stderr what the fake git prints on standard error when it runs diff-tree
 * @returns {string} a directory with node and a git whose diff-tree fails, which otherwise is the real git
 */
function pathWithFailingDiffTree(stderr) {
  const bin = join(tempDir('square2-judge-git-'), 'bin');
  mkdirSync(bin);
  const real = realpathSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
  const say = stderr === '' ? '' : `echo "${stderr}" >&2\n`;
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = diff-tree ]; then ${say}exit 3; fi; done\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  symlinkSync(process.execPath, join(bin, 'node'));
  return bin;
}

test('a git error shows the message of the error when git prints nothing, and never an absolute path', () => {
  for (const said of ['', 'fatal: cannot read $PWD/.git/objects/pack']) {
    const repo = createRepo();
    const base = headOf(repo);
    repo.put('src/other.ts', 'export const other = 1;\n');
    repo.commit('a change');
    const home = tempDir('square2-judge-home-');
    const r = spawnSync(process.execPath, [CHILD, JSON.stringify({ root: repo.root, base, today: TODAY })], { encoding: 'utf8', env: { PATH: pathWithFailingDiffTree(said), HOME: home }, cwd: home });
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.exitCode, 2, result.stderr);
    assert.match(result.stderr, /^\[S2-TOOL\] git failed with exit code 3: /m);
    if (said === '') assert.match(result.stderr, /git diff-tree .* failed \(3\)/);
    else assert.match(result.stderr, /cannot read <root>\/\.git\/objects\/pack/);
    assert.ok(!result.stderr.includes(repo.root), result.stderr);
    assert.ok(!result.stderr.includes(home), result.stderr);
  }
});
