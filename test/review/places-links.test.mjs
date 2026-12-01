import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeRunArtifacts } from '../support/review-artifacts.mjs';
import { cleanup, git, reviewCli, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const REPO = fileURLToPath(new URL('../..', import.meta.url));

/** @returns {{ calls: string[], fetch: typeof fetch }} */
function counting() {
  /** @type {string[]} */
  const calls = [];
  return { calls, fetch: async (input) => { calls.push(String(input)); throw new Error('a test reached the network'); } };
}

/**
 * @param {string} dir
 * @returns {string[]} the names below .square2, sorted
 */
function modelEntries(dir) {
  return readdirSync(join(dir, '.square2'), { recursive: true }).map(String).sort();
}

test('a link to a missing file or a missing directory inside .square2 as --out of review prepare, run and validate is S2-USAGE, nothing written, no network call', async () => {
  const repo = reviewRepo();
  const art = writeRunArtifacts(tempDir('square2-links-art-'), { from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40), branch: 'main' });
  const before = modelEntries(repo.root);
  symlinkSync('.square2/evil.json', join(repo.root, 'file-link.json'));
  symlinkSync('.square2/review.json', join(repo.root, 'settings-link.json'));
  symlinkSync('.square2/missing-dir', join(repo.root, 'dir-link'));
  symlinkSync('dir-link', join(repo.root, 'chain-link'));
  const commands = [
    ['review', 'prepare', '--branch', 'main'],
    ['review', 'run', '--context', art.context],
    ['review', 'validate', '--context', art.context, '--analysis', art.analysis],
  ];
  for (const args of commands) {
    for (const out of ['file-link.json', 'settings-link.json', 'dir-link', 'chain-link', 'dir-link/ctx.json', 'chain-link/sub']) {
      const net = counting();
      const r = await reviewCli([...args, '--out', out], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
      assert.equal(r.code, 2, `${args.join(' ')} --out ${out}: ${shown(r)}`);
      assert.match(r.stdout, /^\[S2-USAGE\] --out "[^"]+" names a place inside \.square2 or the vendored copy of the tool — /, `${args.join(' ')} --out ${out}`);
      assert.deepEqual(net.calls, [], 'no network call');
      assert.deepEqual(modelEntries(repo.root), before, `${args.join(' ')} --out ${out}: nothing written`);
    }
  }
  assert.equal(existsSync(join(repo.root, '.square2', 'missing-dir')), false);
});

test('a loop of links on the way of a written place is S2-USAGE', async () => {
  const repo = reviewRepo();
  symlinkSync('loop-b', join(repo.root, 'loop-a'));
  symlinkSync('loop-a', join(repo.root, 'loop-b'));
  const net = counting();
  const r = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', 'loop-a/ctx'], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] --out "loop-a\/ctx" leads through more than \d+ links or a loop of links — /);
  assert.deepEqual(net.calls, []);
});

test('a link inside the context directory at the name of a file that review run writes is replaced, never followed', async () => {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'b.ts'), 'export const b = 2;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: b']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const ctx = join(tempDir('square2-links-ctx-'), 'ctx');
  const p = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(p.code, 0, shown(p));
  const policyFile = join(repo.root, '.square2', 'policy.json');
  const policy = readFileSync(policyFile, 'utf8');
  symlinkSync(policyFile, join(ctx, 'prompt.md'));
  const ana = join(tempDir('square2-links-ana-'), 'analysis');
  mkdirSync(ana);
  symlinkSync(policyFile, join(ana, 'usage.json'));
  const fakeDir = tempDir('square2-links-codex-');
  const codex = join(fakeDir, 'codex');
  copyFileSync(join(REPO, 'test', 'fixtures', 'fake-codex.mjs'), codex);
  spawnSync('chmod', ['+x', codex]);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, SQ2_AZURE_OPENAI_ENDPOINT: 'https://example.invalid/', SQ2_AZURE_OPENAI_API_KEY: 'k', SQUARE2_CODEX_BIN: codex };
  const r = await reviewCli(['review', 'run', '--context', ctx, '--out', ana, '--model', 'gpt-x'], { cwd: repo.root, env });
  assert.equal(r.code, 0, shown(r));
  assert.equal(readFileSync(policyFile, 'utf8'), policy, 'the target of the link keeps its content');
  assert.equal(lstatSync(join(ctx, 'prompt.md')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(ana, 'usage.json')).isSymbolicLink(), false);
  assert.ok(readFileSync(join(ctx, 'prompt.md'), 'utf8').includes('<!-- square2:range -->'));
});

test('a chain of 16 links on the way of a written place is followed; a chain of 17 is S2-USAGE', async () => {
  const repo = reviewRepo();
  const target = tempDir('square2-links-chain-');
  /** @param {string} name @param {number} n */
  const chain = (name, n) => {
    symlinkSync(target, join(repo.root, `${name}-${n}`));
    for (let i = n - 1; i >= 1; i--) symlinkSync(`${name}-${i + 1}`, join(repo.root, `${name}-${i}`));
  };
  chain('short', 16);
  chain('long', 17);
  const net = counting();
  const long = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', 'long-1/ctx'], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
  assert.equal(long.code, 2, shown(long));
  assert.match(long.stdout, /^\[S2-USAGE\] --out "long-1\/ctx" leads through more than 16 links or a loop of links — /);
  assert.deepEqual(net.calls, []);
  const short = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', 'short-1/ctx'], { cwd: repo.root, env: {} });
  assert.doesNotMatch(short.stdout, /S2-USAGE/, shown(short));
  assert.equal(short.code, 0, shown(short));
});

test('links at the files that review prepare and review validate write are replaced, never followed: their targets keep their content', async () => {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'b.ts'), 'export const b = 2;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: b']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const outside = tempDir('square2-links-targets-');
  const ctx = join(tempDir('square2-links-out-'), 'ctx');
  mkdirSync(ctx);
  const names = ['context.json', 'tree.tar', 'prompt.prefix.md', 'prompt.suffix.md'];
  for (const name of names) {
    writeFileSync(join(outside, name), `old ${name}\n`);
    symlinkSync(join(outside, name), join(ctx, name));
  }
  const p = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(p.code, 0, shown(p));
  for (const name of names) {
    assert.equal(readFileSync(join(outside, name), 'utf8'), `old ${name}\n`, `the target of ${name} keeps its content`);
    assert.equal(lstatSync(join(ctx, name)).isSymbolicLink(), false, `${name} is a plain file`);
  }
  assert.ok(JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8')).range);
  const art = writeRunArtifacts(tempDir('square2-links-validate-'), { from_sha: from, to_sha: to, branch: 'main' });
  writeFileSync(join(outside, 'review.json'), 'old review.json\n');
  symlinkSync(join(outside, 'review.json'), join(art.context, 'review.json'));
  const ok = { validate: async () => ({ ok: true, language: 'en', published: [], demoted: [], questions: [], suggestions: [] }) };
  const v = await reviewCli(['review', 'validate', '--context', art.context, '--analysis', art.analysis], { cwd: repo.root, env: {}, review: ok });
  assert.equal(v.code, 0, shown(v));
  assert.equal(readFileSync(join(outside, 'review.json'), 'utf8'), 'old review.json\n', 'the target of review.json keeps its content');
  assert.equal(lstatSync(join(art.context, 'review.json')).isSymbolicLink(), false);
  assert.ok(JSON.parse(readFileSync(join(art.context, 'review.json'), 'utf8')).input_id);
});

test('.square2 that is a link to another directory is closed where the link leads: review run --out .square2 is S2-USAGE', async () => {
  const repo = reviewRepo();
  const moved = join(tempDir('square2-links-model-'), 'model');
  renameSync(join(repo.root, '.square2'), moved);
  symlinkSync(moved, join(repo.root, '.square2'));
  const art = writeRunArtifacts(tempDir('square2-links-model-art-'), { from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40), branch: 'main' });
  for (const out of ['.square2', '.square2/analysis', moved, join(moved, 'x')]) {
    const r = await reviewCli(['review', 'run', '--context', art.context, '--out', out], { cwd: repo.root, env: {} });
    assert.equal(r.code, 2, `${out}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-USAGE\] --out "[^"]+" names a place inside \.square2 or the vendored copy of the tool — /, out);
  }
  assert.deepEqual(readdirSync(moved).sort(), ['guardrails.json', 'policy.json', 'review.json']);
});
