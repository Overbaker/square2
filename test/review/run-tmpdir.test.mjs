import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReview } from '../../src/review/run.mjs';

/**
 * Run `body` with TMPDIR set to `dir`, then restore it.
 * @template T
 * @param {string} dir
 * @param {() => Promise<T>} body
 * @returns {Promise<T>}
 */
async function withTmpdir(dir, body) {
  const had = Object.hasOwn(process.env, 'TMPDIR');
  const old = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return await body();
  } finally {
    if (had) process.env.TMPDIR = old;
    else delete process.env.TMPDIR;
  }
}

test('the model step runs in the real path of its temporary tree when the temporary directory is behind a link', async () => {
  const base = mkdtempSync(join(tmpdir(), 'square2-run-link-'));
  try {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);

    const repo = join(base, 'repo');
    mkdirSync(repo);
    const git = (/** @type {string[]} */ args) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    git(['init', '-q']);
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'a']);
    const contextDir = join(base, 'context');
    mkdirSync(contextDir);
    git(['archive', '--format=tar', '-o', join(contextDir, 'tree.tar'), 'HEAD']);
    writeFileSync(join(contextDir, 'prompt.prefix.md'), 'prefix\n');
    writeFileSync(join(contextDir, 'prompt.suffix.md'), 'suffix\n');

    /** @type {Array<{ cwd: string, tree: string, real: string }>} */
    const seen = [];
    const analysis = await withTmpdir(link, () => runReview({
      contextDir,
      context: {},
      model: 'gpt-test',
      endpoint: 'https://example.invalid/openai',
      key: 'k'.repeat(32),
      bin: 'codex',
      env: {},
      spawn: async (_bin, args, opts) => {
        seen.push({ cwd: opts.cwd, tree: args[args.indexOf('-C') + 1], real: realpathSync(opts.cwd) });
        writeFileSync(args[args.indexOf('--output-last-message') + 1], '{"findings":[]}');
        return { code: 0, stdout: '', stderr: '' };
      },
    }));
    assert.equal(analysis.result, '{"findings":[]}');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].tree, seen[0].cwd);
    assert.equal(seen[0].real, seen[0].cwd, 'the path holds no link');
    assert.ok(seen[0].cwd.startsWith(`${realpathSync(real)}/`), seen[0].cwd);
    assert.deepEqual(readdirSync(real), [], 'nothing is left in the temporary directory');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
