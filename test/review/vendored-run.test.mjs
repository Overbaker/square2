import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bin, toolSource } from '../support/cli-fixture.mjs';
import { cleanup, git, reviewCli, reviewPolicy, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TOOL = 'tools/square2';

test('review run of a vendored copy in a job without a checkout: no tamper check, no model, the analysis is written', async () => {
  const { src } = toolSource();
  const repo = reviewRepo({ policy: reviewPolicy({ vendored_path: TOOL }), files: { 'src/a.ts': 'export const a = 1;\n' } });
  const v = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(v.code, 0, shown(v));
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'vendor']);
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'cache.ts'), 'export const cacheKey = (id: string) => id;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: cache']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const job = tempDir('square2-job-');
  const p = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', join(job, 'square2-review')], { cwd: repo.root, env: {} });
  assert.equal(p.code, 0, shown(p));
  cpSync(join(repo.root, TOOL), join(job, TOOL), { recursive: true });
  assert.equal(existsSync(join(job, '.square2')), false);
  const fakeDir = tempDir('square2-job-codex-');
  const codex = join(fakeDir, 'codex');
  copyFileSync(join(REPO, 'test', 'fixtures', 'fake-codex.mjs'), codex);
  spawnSync('chmod', ['+x', codex]);
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', SQ2_AZURE_OPENAI_ENDPOINT: 'https://example.invalid/', SQ2_AZURE_OPENAI_API_KEY: 'k', SQUARE2_CODEX_BIN: codex };
  const r = bin(['review', 'run', '--context', 'square2-review', '--out', 'square2-analysis', '--model', 'gpt-x'], { cwd: job, bin: join(job, TOOL, 'bin', 'square2.mjs'), env });
  assert.equal(r.code, 0, shown(r));
  assert.doesNotMatch(r.stdout, /S2-VENDOR|S2-MODEL/);
  assert.match(r.stdout, /^review run: gpt-x answered after 1 attempt\(s\); analysis written to square2-analysis$/m);
  assert.deepEqual(readdirSync(join(job, 'square2-analysis')).sort(), ['candidates.json', 'resolutions.json', 'result.json', 'usage.json']);
  const guard = bin(['review', 'guard-env'], { cwd: job, bin: join(job, TOOL, 'bin', 'square2.mjs'), env: { PATH: process.env.PATH ?? '' } });
  assert.equal(guard.code, 0, shown(guard));
  mkdirSync(join(job, 'empty'));
  const elsewhere = bin(['review', 'run', '--context', '../square2-review', '--out', '../square2-analysis-2', '--model', 'gpt-x'], { cwd: join(job, 'empty'), bin: join(job, TOOL, 'bin', 'square2.mjs'), env });
  assert.equal(elsewhere.code, 0, shown(elsewhere));
});
