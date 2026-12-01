import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, git, reviewCli, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const REPO = fileURLToPath(new URL('../..', import.meta.url));

test('a call id of the context that is no call-<n> is refused before anything is written or started', async () => {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'b.ts'), 'export const b = 2;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: b']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const ctx = join(repo.root, 'ctx');
  const p = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(p.code, 0, shown(p));
  const fakeDir = tempDir('square2-callid-codex-');
  const codex = join(fakeDir, 'codex');
  copyFileSync(join(REPO, 'test', 'fixtures', 'fake-codex.mjs'), codex);
  spawnSync('chmod', ['+x', codex]);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, SQ2_AZURE_OPENAI_ENDPOINT: 'https://example.invalid/', SQ2_AZURE_OPENAI_API_KEY: 'k', SQUARE2_CODEX_BIN: codex };
  const context = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
  const before = readdirSync(ctx).sort();
  for (const id of ['x/../../.square2/pwned', 'call-1/../x', 'call-x', 7]) {
    writeFileSync(join(ctx, 'context.json'), JSON.stringify({ ...context, calls: [{ id, group: context.groups[0].id, commits: [], prompt_suffix_file: 'prompt.suffix.md', changed_lines: {}, shown_files: [] }] }));
    const ana = join(tempDir('square2-callid-ana-'), 'analysis');
    const r = await reviewCli(['review', 'run', '--context', ctx, '--out', ana, '--model', 'gpt-x'], { cwd: repo.root, env });
    assert.equal(r.code, 2, `${id}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-REVIEW-MODEL\] invalid call id /, String(id));
    assert.equal(existsSync(join(repo.root, '.square2', 'pwned.md')), false);
    assert.deepEqual(readdirSync(ctx).sort(), before, `${id}: nothing written into the context directory`);
    assert.equal(existsSync(ana), false);
    assert.equal(existsSync(join(fakeDir, 'observed.jsonl')), false, 'the model program never started');
  }
});
