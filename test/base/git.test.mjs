import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_REDIRECT_VARS, GitError, NO_HOOKS, cleanHead, convertedLineEnds, git, gitEnv, headHistory, isAncestor, isRegularFile, isShallow, listFiles, listIndex, parentsOf, resolveBase, runGit, shortStatus, snapshotDiff, statusSnapshot, topLevel, unstagedPaths } from '../../src/base/git.mjs';
import { archiveTree } from '../../src/base/git/archive.mjs';
import { nameStatus, resolveCommit } from '../../src/base/git/diff.mjs';
import { blobAt, blobText } from '../../src/base/git/show.mjs';
import { isNoCommit } from '../../src/base/git/show.mjs';

const dirs = /** @type {string[]} */ ([]);
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** @returns {string} */
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'square2-base-git-'));
  dirs.push(d);
  return d;
}

const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
};

/** @param {string} cwd @param {string[]} args @returns {string} */
function sh(cwd, args) {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
}

/** @param {string} dir @param {string} path @param {string} text */
function put(dir, path, text) {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** @param {string} dir @param {string} message @returns {string} */
function commit(dir, message) {
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return sh(dir, ['rev-parse', 'HEAD']).trim();
}

/** @returns {string} */
function repo() {
  const dir = tempDir();
  sh(dir, ['init', '-q', '-b', 'main']);
  return dir;
}

test('gitEnv removes the redirect variables and pins the locale', () => {
  const base = Object.fromEntries([...GIT_REDIRECT_VARS.map((k) => [k, '/x']), ['git_dir', '/y'], ['PATH', '/bin']]);
  const env = gitEnv(base);
  for (const k of GIT_REDIRECT_VARS) assert.equal(k in env, false, k);
  assert.equal('git_dir' in env, false);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.LC_ALL, 'C');
});

test('gitEnv is the allow-listed environment without the redirect variables', () => {
  const env = gitEnv({ GITHUB_TOKEN: 't', GIT_DIR: '/x', GIT_CONFIG_GLOBAL: '/g', PATH: '/bin', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
});

test('a run with GIT_DIR set in the caller still reads the given repository', async () => {
  const a = repo();
  put(a, 'a.txt', 'a\n');
  const shaA = commit(a, 'a');
  const b = repo();
  put(b, 'b.txt', 'b\n');
  commit(b, 'b');
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = join(b, '.git');
  process.env.GIT_WORK_TREE = b;
  try {
    assert.equal((await git(a, ['rev-parse', 'HEAD'])).trim(), shaA);
    assert.deepEqual(await listFiles(a), ['a.txt']);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('hooks are off: the hooks path is os.devNull and a hook never runs', async () => {
  assert.equal(NO_HOOKS, devNull);
  const dir = repo();
  assert.equal((await git(dir, ['config', 'core.hooksPath'])).trim(), devNull);
  const hook = join(dir, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\necho ran > "${join(dir, 'hook-ran')}"\nexit 1\n`);
  chmodSync(hook, 0o755);
  put(dir, 'a.txt', 'a\n');
  await git(dir, ['add', 'a.txt']);
  await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'a'], { config: ['commit.gpgsign=false'] });
  assert.deepEqual(await listFiles(dir), ['a.txt']);
  assert.equal(existsSync(join(dir, 'hook-ran')), false);
  assert.equal((await git(dir, ['log', '-1', '--format=%G?'])).trim(), 'N');
});

test('runGit resolves with the exit code; git throws GitError; topLevel', async () => {
  const dir = repo();
  const res = await runGit(dir, ['rev-parse', '--verify', '--quiet', 'nope']);
  assert.equal(res.code, 1);
  await assert.rejects(git(dir, ['rev-parse', '--verify', 'nope']), GitError);
  assert.ok((await topLevel(dir))?.endsWith(dir.split('/').pop() ?? ''));
  assert.equal(await topLevel(tempDir()), null);
});

test('listIndex, listFiles, statusSnapshot and snapshotDiff', async () => {
  const dir = repo();
  put(dir, '.gitignore', 'ignored.txt\n');
  put(dir, 'b.txt', 'b\n');
  put(dir, 'a/x.sh', 'echo\n');
  chmodSync(join(dir, 'a/x.sh'), 0o755);
  commit(dir, 'one');
  put(dir, 'new.txt', 'n\n');
  put(dir, 'ignored.txt', 'i\n');

  const index = await listIndex(dir);
  assert.deepEqual([...index.keys()].sort(), ['.gitignore', 'a/x.sh', 'b.txt']);
  assert.equal(index.get('a/x.sh')?.mode, '100755');
  assert.equal(index.get('b.txt')?.mode, '100644');
  assert.deepEqual(await listFiles(dir), ['.gitignore', 'a/x.sh', 'b.txt', 'new.txt']);

  const before = await statusSnapshot(dir);
  writeFileSync(join(dir, 'b.txt'), 'changed\n');
  writeFileSync(join(dir, 'other.txt'), 'o\n');
  writeFileSync(join(dir, 'ignored.txt'), 'changed too\n');
  writeFileSync(join(dir, 'new.txt'), 'n2\n');
  const afterSnap = await statusSnapshot(dir);
  assert.deepEqual(snapshotDiff(before, afterSnap), ['\0status', 'b.txt', 'new.txt', 'other.txt']);
  assert.deepEqual(snapshotDiff(afterSnap, await statusSnapshot(dir)), []);
});

test('isShallow on a shallow clone; parentsOf and isAncestor', async () => {
  const dir = repo();
  put(dir, 'a.txt', '1\n');
  const c1 = commit(dir, 'one');
  put(dir, 'a.txt', '2\n');
  const c2 = commit(dir, 'two');
  assert.equal(await isShallow(dir), false);
  assert.deepEqual(await parentsOf(dir, c1), []);
  assert.deepEqual(await parentsOf(dir, c2), [c1]);
  assert.equal(await isAncestor(dir, c1, c2), true);
  assert.equal(await isAncestor(dir, c2, c1), false);
  const clone = join(tempDir(), 'clone');
  sh(dir, ['clone', '-q', '--depth', '1', `file://${dir}`, clone]);
  assert.equal(await isShallow(clone), true);
});

test('resolveBase: an explicit base, the merge base with origin/<branch>, else null', async () => {
  const upstream = repo();
  put(upstream, 'a.txt', '1\n');
  const c1 = commit(upstream, 'one');
  const dir = join(tempDir(), 'work');
  sh(upstream, ['clone', '-q', upstream, dir]);
  put(upstream, 'a.txt', '2\n');
  commit(upstream, 'two upstream');
  sh(dir, ['fetch', '-q', 'origin']);
  put(dir, 'b.txt', 'b\n');
  const local = commit(dir, 'local');

  assert.equal(await resolveBase(dir, { base: 'HEAD' }), local);
  assert.equal(await resolveBase(dir, { base: c1.slice(0, 10), branch: 'main' }), c1);
  await assert.rejects(resolveBase(dir, { base: 'no-such-rev' }), GitError);
  await assert.rejects(resolveBase(dir, { base: '--all' }), GitError);
  assert.equal(await resolveBase(dir, { branch: 'main' }), c1);
  assert.equal(await resolveBase(dir, { branch: 'missing' }), null);
  assert.equal(await resolveBase(dir, {}), null);
  assert.equal(await resolveBase(dir), null);
});

test('blobAt and nameStatus', async () => {
  const dir = repo();
  put(dir, 'sub/a.txt', 'one\n');
  put(dir, 'gone.txt', 'g\n');
  const c1 = commit(dir, 'one');
  sh(dir, ['mv', 'sub/a.txt', 'sub/renamed.txt']);
  sh(dir, ['rm', '-q', 'gone.txt']);
  put(dir, 'added.txt', 'new\n');
  const c2 = commit(dir, 'two');

  assert.deepEqual(await blobAt(dir, c1, 'sub/a.txt'), { kind: 'blob', text: 'one\n' });
  assert.deepEqual(await blobAt(join(dir, 'sub'), c1, 'a.txt'), { kind: 'blob', text: 'one\n' });
  assert.deepEqual(await blobAt(dir, c2, 'sub/a.txt'), { kind: 'absent' });
  assert.deepEqual(await blobAt(dir, null, 'sub/a.txt'), { kind: 'no-commit' });
  assert.deepEqual(await blobAt(dir, '0000000', 'sub/a.txt'), { kind: 'no-commit' });
  assert.deepEqual(await blobAt(dir, 'no-such-rev', 'sub/a.txt'), { kind: 'no-commit' });
  assert.equal(blobText(await blobAt(dir, c1, 'gone.txt')), 'g\n');

  const status = await nameStatus(dir, c1, c2);
  assert.deepEqual(Object.fromEntries(status), {
    'added.txt': { status: 'A', old: null },
    'gone.txt': { status: 'D', old: null },
    'sub/renamed.txt': { status: 'R', old: 'sub/a.txt' },
  });
  const fromEmpty = await nameStatus(dir, null, c1);
  assert.deepEqual([...fromEmpty.keys()].sort(), ['gone.txt', 'sub/a.txt']);
  assert.equal(await resolveCommit(dir, 'HEAD'), c2);
  assert.equal(await resolveCommit(dir, '-x'), null);
});

test('runGit: a large input to a failing command resolves with its code; no input closes standard input', async () => {
  const dir = repo();
  const failed = await runGit(dir, ['not-a-subcommand'], { input: 'x'.repeat(1024 * 1024) });
  assert.notEqual(failed.code, 0);
  const blob = await runGit(dir, ['hash-object', '--stdin']);
  assert.equal(blob.code, 0);
  assert.equal(blob.stdout.trim(), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});

test('runGit rejects with GitError when git cannot be started or hits the time limit', async () => {
  await assert.rejects(runGit(join(tempDir(), 'missing'), ['status']), GitError);
  const dir = repo();
  const started = Date.now();
  await assert.rejects(runGit(dir, ['-c', 'alias.slow=!exec sleep 5', 'slow'], { timeoutMs: 200 }), (/** @type {any} */ err) => err instanceof GitError && /ended by SIG/.test(err.message));
  assert.ok(Date.now() - started < 4000);
});

test('blobAt reads a blob from a commit or a tree; a directory or missing path is absent', async () => {
  const dir = repo();
  put(dir, 'src/a.txt', 'one\n');
  const c1 = commit(dir, 'one');
  const tree = sh(dir, ['rev-parse', 'HEAD^{tree}']).trim();
  assert.deepEqual(await blobAt(dir, tree, 'src/a.txt'), { kind: 'blob', text: 'one\n' });
  assert.deepEqual(await blobAt(dir, tree, 'src/a.txt'), await blobAt(dir, c1, 'src/a.txt'));
  assert.deepEqual(await blobAt(dir, 'HEAD', 'src'), { kind: 'absent' });
  assert.deepEqual(await blobAt(dir, tree, 'src'), { kind: 'absent' });
  assert.deepEqual(await blobAt(dir, 'HEAD', 'missing.txt'), { kind: 'absent' });
  assert.deepEqual(await blobAt(dir, 'no-such-rev', 'src/a.txt'), { kind: 'no-commit' });
  assert.deepEqual(await blobAt(dir, '--all', 'src/a.txt'), { kind: 'no-commit' });
  assert.deepEqual(await blobAt(dir, '-x', 'src/a.txt'), { kind: 'no-commit' });
});

test('headHistory: full, abbreviated, unknown and non-hex ids, and lookups started together', async () => {
  const dir = repo();
  put(dir, 'a.txt', '1\n');
  const c1 = commit(dir, 'one');
  put(dir, 'a.txt', '2\n');
  const c2 = commit(dir, 'two');
  const resolve = headHistory(dir);
  const [a, b, c] = await Promise.all([resolve(c1), resolve(c2.slice(0, 10)), resolve(c1.slice(0, 7))]);
  assert.equal(a, c1);
  assert.equal(b, c2);
  assert.equal(c, c1);
  assert.equal(await resolve('deadbeefdeadbeef'), undefined);
  assert.equal(await resolve('not-hex'), undefined);
  assert.equal(await resolve(c1.toUpperCase()), undefined);
  assert.equal(await resolve('abc'), undefined);
});

test('cleanHead: the HEAD id only for a clean checkout', async () => {
  const dir = repo();
  put(dir, '.gitignore', 'ignored.txt\n');
  put(dir, 'a.txt', '1\n');
  const c1 = commit(dir, 'one');
  assert.equal(await cleanHead(dir), c1);
  put(dir, 'ignored.txt', 'i\n');
  assert.equal(await cleanHead(dir), c1);
  put(dir, 'new.txt', 'n\n');
  assert.equal(await cleanHead(dir), null);
  rmSync(join(dir, 'new.txt'));
  put(dir, 'a.txt', '2\n');
  assert.equal(await cleanHead(dir), null);
});

test('convertedLineEnds: tracked LF files with CRLF or mixed ends in the work tree', async () => {
  const dir = repo();
  put(dir, 'crlf.txt', 'a\nb\n');
  put(dir, 'mixed.txt', 'a\nb\n');
  put(dir, 'lf.txt', 'a\nb\n');
  commit(dir, 'one');
  put(dir, 'crlf.txt', 'a\r\nb\r\n');
  put(dir, 'mixed.txt', 'a\r\nb\n');
  assert.deepEqual(await convertedLineEnds(dir, ['lf.txt', 'mixed.txt', 'crlf.txt']), ['crlf.txt', 'mixed.txt']);
  assert.deepEqual(await convertedLineEnds(dir, ['lf.txt']), []);
  assert.deepEqual(await convertedLineEnds(dir, []), []);
});

test('unstagedPaths and shortStatus', async () => {
  const dir = repo();
  put(dir, 'a.txt', '1\n');
  put(dir, 'staged.txt', '1\n');
  put(dir, 'both.txt', '1\n');
  commit(dir, 'one');
  put(dir, 'a.txt', '2\n');
  put(dir, 'staged.txt', '2\n');
  put(dir, 'both.txt', '2\n');
  sh(dir, ['add', 'staged.txt', 'both.txt']);
  put(dir, 'both.txt', '3\n');
  put(dir, 'new "q".txt', 'n\n');
  put(dir, 'skip/x.txt', 'x\n');

  const snap = await statusSnapshot(dir);
  assert.deepEqual(unstagedPaths(snap).sort(), ['a.txt', 'both.txt', 'new "q".txt', 'skip/x.txt']);
  assert.deepEqual(await shortStatus(dir, (p) => !p.startsWith('skip/')), [' M a.txt', 'MM both.txt', 'M  staged.txt', '?? "new \\"q\\".txt"']);
  assert.deepEqual(await shortStatus(dir, () => false), []);
});

test('archiveTree writes the tree of a commit as a tar file', async () => {
  const dir = repo();
  put(dir, 'a.txt', '1\n');
  put(dir, 'sub/b.txt', '2\n');
  const c1 = commit(dir, 'one');
  const out = join(tempDir(), 'deep', 'tree.tar');
  const res = await archiveTree(dir, c1, out);
  assert.equal(res.path, out);
  assert.equal(res.sha, c1);
  assert.ok(res.bytes > 0);
  assert.equal(res.sha256, createHash('sha256').update(readFileSync(out)).digest('hex'));
  assert.deepEqual(execFileSync('tar', ['-tf', out], { encoding: 'utf8' }).split('\n').filter((l) => l !== '' && !l.endsWith('/')).sort(), ['a.txt', 'sub/b.txt']);
  const elsewhere = join(tempDir(), 'x');
  await assert.rejects(archiveTree(dir, `--output=${elsewhere}`, join(tempDir(), 't.tar')), /invalid commit/);
  assert.equal(existsSync(elsewhere), false);
});

test('a relative root and a root through a symbolic link give the results of the real root', async () => {
  const real = realpathSync(repo());
  put(real, '.gitignore', 'ignored.txt\n');
  put(real, 'a.txt', '1\n');
  put(real, 'sub/b.txt', '2\n');
  put(real, 'target.txt', 't\n');
  symlinkSync('target.txt', join(real, 'link.txt'));
  symlinkSync('sub', join(real, 'linkdir'));
  commit(real, 'one');
  put(real, 'a.txt', 'changed\n');
  put(real, 'new.txt', 'n\n');
  put(real, 'ignored.txt', 'i\n');
  const outside = join(tempDir(), 'through-link');
  symlinkSync(real, outside);

  const expectedFiles = await listFiles(real);
  assert.deepEqual(expectedFiles, ['.gitignore', 'a.txt', 'new.txt', 'sub/b.txt', 'target.txt']);
  const before = await statusSnapshot(real);
  assert.ok(String(before.get('a.txt')).startsWith('file:'));
  assert.deepEqual(unstagedPaths(before).sort(), ['a.txt', 'new.txt']);
  assert.equal(isRegularFile(join(real, 'a.txt')), true);
  assert.equal(isRegularFile(join(real, 'link.txt')), false);
  assert.equal(isRegularFile(join(real, 'linkdir', 'b.txt')), false);

  const saved = process.cwd();
  try {
    process.chdir(real);
    for (const root of ['.', './', 'sub/..']) {
      assert.deepEqual(await listFiles(root), expectedFiles, root);
      const snap = await statusSnapshot(root);
      assert.deepEqual(snap, before, root);
      assert.deepEqual(unstagedPaths(snap), unstagedPaths(before), root);
    }
    assert.equal(isRegularFile('a.txt'), true);
    assert.equal(isRegularFile('a.txt', '.'), true);
    assert.equal(isRegularFile('link.txt', '.'), false);
    assert.equal(isRegularFile('linkdir/b.txt', '.'), false);
    process.chdir(join(real, 'sub'));
    assert.deepEqual(await listFiles('..'), expectedFiles);
  } finally {
    process.chdir(saved);
  }

  assert.deepEqual(await listFiles(outside), expectedFiles);
  const viaLink = await statusSnapshot(outside);
  assert.deepEqual(viaLink, before);
  assert.deepEqual(unstagedPaths(viaLink), unstagedPaths(before));
  assert.equal(isRegularFile(join(outside, 'a.txt'), outside), true);
  assert.equal(isRegularFile(join(outside, 'link.txt'), outside), false);
  assert.equal(isRegularFile(join(outside, 'linkdir', 'b.txt'), outside), false);

  writeFileSync(join(real, 'a.txt'), 'second write\n');
  for (const root of [real, outside]) {
    assert.deepEqual(snapshotDiff(before, await statusSnapshot(root)), ['a.txt'], root);
  }
});

test('isRegularFile with a root: only regular files inside it, written through links above it or not', () => {
  const top = realpathSync(tempDir());
  const real = join(top, 'real');
  mkdirSync(join(real, 'sub'), { recursive: true });
  writeFileSync(join(real, 'a.txt'), 'a\n');
  writeFileSync(join(real, 'sub', 'b.txt'), 'b\n');
  writeFileSync(join(top, 'outside.txt'), 'o\n');
  symlinkSync(real, join(top, 'far'));
  symlinkSync(join(top, 'outside.txt'), join(top, 'fileroot'));
  symlinkSync('.', join(real, 'self'));
  symlinkSync('a.txt', join(real, 'link.txt'));
  const far = join(top, 'far');

  assert.equal(isRegularFile(join(real, 'a.txt'), real), true);
  assert.equal(isRegularFile(join(real, 'sub', 'b.txt'), real), true);
  assert.equal(isRegularFile(join(far, 'a.txt'), real), true);
  assert.equal(isRegularFile(join(real, 'a.txt'), far), true);
  assert.equal(isRegularFile(join(far, 'sub', 'b.txt'), far), true);
  assert.equal(isRegularFile(join(real, '..', 'outside.txt'), real), false);
  assert.equal(isRegularFile(join(top, 'outside.txt'), real), false);
  assert.equal(isRegularFile('/etc/passwd', real), false);
  assert.equal(isRegularFile(join(real, 'self', 'a.txt'), real), false);
  assert.equal(isRegularFile(join(far, 'self', 'a.txt'), real), false);
  assert.equal(isRegularFile(join(real, 'link.txt'), real), false);
  assert.equal(isRegularFile(join(real, 'sub'), real), false);
  assert.equal(isRegularFile(real, real), false);
  assert.equal(isRegularFile(join(real, 'missing.txt'), real), false);
  assert.equal(isRegularFile(join(top, 'fileroot'), join(top, 'fileroot')), false);
  assert.equal(isRegularFile(join(top, 'outside.txt'), join(top, 'outside.txt')), false);
  assert.equal(isRegularFile(join(top, 'fileroot', 'x'), join(top, 'fileroot')), false);
  assert.equal(isRegularFile(join(real, 'a.txt'), join(top, 'missing')), false);

  const saved = process.cwd();
  try {
    process.chdir(top);
    assert.equal(isRegularFile('real/../outside.txt', 'real'), false);
    assert.equal(isRegularFile('/etc/passwd', 'real'), false);
    assert.equal(isRegularFile('outside.txt', 'real'), false);
    assert.equal(isRegularFile('real/a.txt', 'real'), true);
    assert.equal(isRegularFile('far/a.txt', 'real'), true);
    assert.equal(isRegularFile('real/a.txt', 'far'), true);
    assert.equal(isRegularFile('real/self/a.txt', 'real'), false);
    assert.equal(isRegularFile('far/self/a.txt', 'far'), false);
    assert.equal(isRegularFile('real/link.txt', 'real'), false);
    assert.equal(isRegularFile('fileroot', 'fileroot'), false);
    process.chdir(real);
    assert.equal(isRegularFile('a.txt', '.'), true);
    assert.equal(isRegularFile('../outside.txt', '.'), false);
    assert.equal(isRegularFile('sub/../a.txt', '.'), true);
    assert.equal(isRegularFile('self/a.txt', '.'), false);
    assert.equal(isRegularFile('a.txt', '../far'), true);
  } finally {
    process.chdir(saved);
  }
});

test('runGit names a directory that does not exist; topLevel is null there', async () => {
  const missing = join(tempDir(), 'missing');
  await assert.rejects(runGit(missing, ['status']), (/** @type {any} */ err) => err instanceof GitError && err.message === `cannot run git: no directory ${missing}`);
  assert.equal(await topLevel(missing), null);
});

test('a relative root is resolved when the function is called', async () => {
  const dir = realpathSync(repo());
  put(dir, 'a.txt', '1\n');
  const c1 = commit(dir, 'one');
  put(dir, 'a.txt', '2\n');
  const other = realpathSync(tempDir());
  const expectedFiles = await listFiles(dir);
  const expectedSnap = await statusSnapshot(dir);
  const saved = process.cwd();
  try {
    process.chdir(dir);
    const files = listFiles('.');
    const snap = statusSnapshot('.');
    const lookup = headHistory('.');
    const index = listIndex('.');
    const clean = cleanHead('.');
    process.chdir(other);
    assert.deepEqual(await files, expectedFiles);
    assert.deepEqual(await snap, expectedSnap);
    assert.equal(await lookup(c1.slice(0, 8)), c1);
    assert.deepEqual([...(await index).keys()], ['a.txt']);
    assert.equal(await clean, null);
    process.chdir(dir);
    const base = resolveBase('.', { base: 'HEAD' });
    process.chdir(other);
    assert.equal(await base, c1);
  } finally {
    process.chdir(saved);
  }
});

test('convertedLineEnds takes any number of paths: 40,000 long ones give the same result as the real ones alone', async () => {
  const dir = repo();
  put(dir, 'crlf.txt', 'a\nb\n');
  put(dir, 'lf.txt', 'a\nb\n');
  put(dir, 'sub/mixed.txt', 'a\nb\n');
  commit(dir, 'one');
  put(dir, 'crlf.txt', 'a\r\nb\r\n');
  put(dir, 'sub/mixed.txt', 'a\r\nb\n');
  const filler = Array.from({ length: 40_000 }, (_, i) => `missing/${'x'.repeat(60)}-${i}.txt`);
  const paths = [...filler.slice(0, 20_000), 'crlf.txt', 'lf.txt', ...filler.slice(20_000), ':(literal)sub/mixed.txt'];
  assert.ok(paths.join(' ').length > 2 * 1024 * 1024, 'more than one argument list can hold');
  assert.deepEqual(await convertedLineEnds(dir, paths), await convertedLineEnds(dir, ['crlf.txt', 'lf.txt', ':(literal)sub/mixed.txt']));
  assert.deepEqual(await convertedLineEnds(dir, paths), ['crlf.txt', 'sub/mixed.txt']);
});

test('convertedLineEnds reads the line-end fields only, never the path', async () => {
  const dir = repo();
  put(dir, 'i/lf/w/crlf/a.txt', 'a\nb\n');
  put(dir, 'w/mixed/b.txt', 'a\nb\n');
  put(dir, 'w/crlf/c.txt', 'a\nb\n');
  commit(dir, 'one');
  put(dir, 'w/crlf/c.txt', 'a\r\nb\r\n');
  assert.deepEqual(await convertedLineEnds(dir, ['i/lf/w/crlf/a.txt', 'w/mixed/b.txt', 'w/crlf/c.txt']), ['w/crlf/c.txt']);
});

test('blobAt maps a missing or unusable base to no-commit, a missing path to absent and a file to its blob', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-show-'));
  try {
    sh(dir, ['init', '-q', '-b', 'main']);
    put(dir, 'a.txt', 'hello\n');
    const sha = commit(dir, 'a');
    for (const base of [undefined, null, '', '0'.repeat(40), 'f'.repeat(40), '--output=x']) {
      assert.deepEqual(await blobAt(dir, base, 'a.txt'), { kind: 'no-commit' }, String(base));
    }
    assert.ok(isNoCommit('000000'));
    assert.deepEqual(await blobAt(dir, sha, 'missing.txt'), { kind: 'absent' });
    assert.deepEqual(await blobAt(dir, sha, 'a.txt'), { kind: 'blob', text: 'hello\n' });
    assert.equal(blobText({ kind: 'absent' }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
