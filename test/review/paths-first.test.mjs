import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractTar } from '../../src/review/run.mjs';
import { cleanup, git, reviewCli, reviewRepo, reviewSettings, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

/** Lines of the excluded blob: its diff alone (three bytes a line) is more than the 256 MiB that the runner of git reads. */
const HUGE_LINES = 96 * 1024 * 1024;

/**
 * Write a blob of HUGE_LINES lines `a` into the object store without a file of the work tree.
 * @param {string} root
 * @returns {Promise<string>} its id
 */
function hugeBlob(root) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['hash-object', '-w', '--stdin'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`hash-object ${code}`))));
    const chunk = Buffer.from('a\n'.repeat(1024 * 1024));
    let left = HUGE_LINES / (1024 * 1024);
    const pump = () => {
      while (left > 0) {
        left--;
        if (!child.stdin.write(chunk)) {
          child.stdin.once('drain', pump);
          return;
        }
      }
      child.stdin.end();
    };
    pump();
  });
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function filesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

test('a range whose only change is an excluded file with a diff larger than the output limit of git succeeds with an empty diff', async () => {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  const blob = await hugeBlob(repo.root);
  git(repo.root, ['update-index', '--add', '--cacheinfo', `100644,${blob},dist/app.min.js`]);
  git(repo.root, ['commit', '-q', '-m', 'build: minified bundle']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const ctx = join(tempDir('square2-paths-huge-'), 'ctx');
  const r = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(r.code, 0, shown(r));
  const context = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
  assert.deepEqual(context.changed_lines, {});
  assert.deepEqual(context.excluded.map((/** @type {any} */ e) => e.path), ['dist/app.min.js']);
  assert.ok(context.excluded[0].bytes >= HUGE_LINES * 2);
  const suffix = readFileSync(join(ctx, context.prompt_suffix_file), 'utf8');
  assert.doesNotMatch(suffix, /^diff --git /m, 'the diff is empty');
  assert.doesNotMatch(suffix, /^\+a$/m);
});

test('excluded files that are binary, empty or changed in mode only, with a space, " b/" and a quote in their names, are in no diff of the context and not in the archive; only the path lists name them', async () => {
  const repo = reviewRepo({
    review: reviewSettings({ exclude: ['weird/**'] }),
    files: { 'src/keep.ts': 'export const keep = 1;\n', 'weird/mode b/run "x".sh': 'echo MODE-MARKER\n', 'weird/gone.txt': 'RENAMED-IN-MARKER one\nRENAMED-IN-MARKER two\n', 'keep/old.txt': 'RENAMED-OUT one\nRENAMED-OUT two\n' },
  });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  mkdirSync(join(repo.root, 'weird', 'data b'), { recursive: true });
  writeFileSync(join(repo.root, 'weird', 'data b', 'blob "q".bin'), Buffer.from([0, 1, 2, 66, 73, 78, 77, 65, 82, 75, 0, 255]));
  mkdirSync(join(repo.root, 'weird', 'empty b'), { recursive: true });
  writeFileSync(join(repo.root, 'weird', 'empty b', 'e"q".txt'), '');
  chmodSync(join(repo.root, 'weird', 'mode b', 'run "x".sh'), 0o755);
  writeFileSync(join(repo.root, 'src', 'keep.ts'), 'export const keep = 2;\n');
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: odd files']);
  mkdirSync(join(repo.root, 'keep', 'new "q" b'), { recursive: true });
  git(repo.root, ['mv', 'weird/gone.txt', 'keep/new "q" b/in.txt']);
  git(repo.root, ['mv', 'keep/old.txt', 'weird/out "q" b.txt']);
  git(repo.root, ['commit', '-q', '-m', 'chore: move notes']);
  const to = git(repo.root, ['rev-parse', 'HEAD']);
  const ctx = join(tempDir('square2-paths-odd-'), 'ctx');
  const r = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(r.code, 0, shown(r));
  const tree = tempDir('square2-paths-odd-tree-');
  extractTar(join(ctx, 'tree.tar'), tree);
  const names = ['data b', 'blob "q"', 'empty b', 'mode b', 'run "x"', 'out "q" b', 'BINMARK', 'MODE-MARKER', 'weird/'];
  for (const file of filesBelow(ctx).filter((f) => !f.endsWith('context.json'))) {
    const text = readFileSync(file, 'latin1').split('\n').filter((l) => !l.startsWith('Paths: ')).join('\n');
    for (const n of names.filter((x) => !(file.endsWith('tree.tar') && x === 'weird/'))) assert.ok(!text.includes(n), `${n} in ${file.slice(ctx.length)}`);
    assert.doesNotMatch(text, /^(?:Binary files|old mode|new mode)/m, file.slice(ctx.length));
  }
  for (const file of filesBelow(tree)) assert.ok(!file.slice(tree.length).startsWith('/weird'), file.slice(tree.length));
  const context = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
  assert.deepEqual(Object.keys(context.changed_lines).sort(), ['keep/new "q" b/in.txt', 'keep/old.txt', 'src/keep.ts']);
  for (const call of [context.changed_lines]) assert.ok(Object.keys(call).every((p) => !p.startsWith('weird/')));
  const suffix = readFileSync(join(ctx, context.prompt_suffix_file), 'utf8');
  assert.match(suffix, /^\+RENAMED-IN-MARKER one$/m, 'the kept side of a rename from an excluded path is an added file');
  assert.match(suffix, /^-RENAMED-OUT one$/m, 'the kept side of a rename to an excluded path is a deleted file');
});
