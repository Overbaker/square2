import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bin } from '../support/cli-fixture.mjs';
import { cleanup, git, reviewCli, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const REPO = fileURLToPath(new URL('../..', import.meta.url));

test('without git on PATH, review run and review guard-env work in a directory without a repository; the place rule holds; other commands are S2-TOOL', async () => {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'b.ts'), 'export const b = 2;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: b']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const job = tempDir('square2-nogit-job-');
  const p = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', join(job, 'square2-review')], { cwd: repo.root, env: {} });
  assert.equal(p.code, 0, shown(p));
  const path = tempDir('square2-nogit-path-');
  symlinkSync(process.execPath, join(path, 'node'));
  assert.notEqual(spawnSync('git', ['--version'], { env: { PATH: path } }).status, 0, 'no git on this PATH');
  const codex = join(tempDir('square2-nogit-codex-'), 'codex');
  copyFileSync(join(REPO, 'test', 'fixtures', 'fake-codex.mjs'), codex);
  spawnSync('chmod', ['+x', codex]);
  const env = { PATH: path, HOME: job, SQ2_AZURE_OPENAI_ENDPOINT: 'https://example.invalid/', SQ2_AZURE_OPENAI_API_KEY: 'k', SQUARE2_CODEX_BIN: codex };
  const guard = bin(['review', 'guard-env'], { cwd: job, env: { PATH: path } });
  assert.equal(guard.code, 0, shown(guard));
  assert.equal(guard.stdout, 'guard-env: no GitHub credentials in the environment\n');
  const run = bin(['review', 'run', '--context', 'square2-review', '--out', 'square2-analysis', '--model', 'gpt-x'], { cwd: job, env });
  assert.equal(run.code, 0, shown(run));
  assert.deepEqual(readdirSync(join(job, 'square2-analysis')).sort(), ['candidates.json', 'resolutions.json', 'result.json', 'usage.json']);
  mkdirSync(join(job, '.square2'));
  const refused = bin(['review', 'run', '--context', 'square2-review', '--out', '.square2/analysis', '--model', 'gpt-x'], { cwd: job, env });
  assert.equal(refused.code, 2, shown(refused));
  assert.match(refused.stdout, /^\[S2-USAGE\] --out "\.square2\/analysis" names a place inside \.square2 or the vendored copy of the tool — /);
  assert.equal(existsSync(join(job, '.square2', 'analysis')), false);
  const viaRoot = bin(['--root', job, 'review', 'run', '--context', join(job, 'square2-review'), '--out', join(job, '.square2', 'x'), '--model', 'gpt-x'], { cwd: tempDir('square2-nogit-cwd-'), env });
  assert.equal(viaRoot.code, 2, shown(viaRoot));
  assert.match(viaRoot.stdout, /^\[S2-USAGE\] --out "x" names a place inside \.square2/);
  const copy = join(tempDir('square2-nogit-repo-'), 'repo');
  cpSync(repo.root, copy, { recursive: true });
  for (const args of [['review', 'prepare'], ['check'], ['budget']]) {
    const r = bin(args, { cwd: copy, env: { PATH: path } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-TOOL\] git cannot run, so the repository cannot be found — /, args.join(' '));
  }
});
