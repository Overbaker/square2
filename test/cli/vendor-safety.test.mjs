import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { BIN, TODAY, bin, cli, shown, simpleRepo, toolSource } from '../support/cli-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const TOOL = 'tools/square2';

function consumer() {
  return simpleRepo((m) => { m.policy.vendored_path = TOOL; });
}

/**
 * @param {string} root
 * @returns {string[]} the entries of tools/ and of .square2/ that vendor may leave
 */
function leftovers(root) {
  const tools = existsSync(join(root, 'tools')) ? readdirSync(join(root, 'tools')) : [];
  return [...tools.filter((n) => n !== 'square2'), ...readdirSync(join(root, '.square2')).filter((n) => n.endsWith('.tmp'))];
}

/**
 * @param {(src: string) => void} extra
 * @param {RegExp} line
 */
function refusedSource(extra, line) {
  const { src } = toolSource({ extra });
  const repo = consumer();
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, line);
  assert.equal(existsSync(join(repo.root, TOOL)), false, 'nothing stays in the tree of the consumer');
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
  assert.deepEqual(leftovers(repo.root), []);
  return { r, repo };
}

test('a link of the source to a file outside the checkout of the source is S2-VENDOR, and its content is not copied', () => {
  const outside = join(tempDir('square2-vendor-secret-'), 'secret.txt');
  writeFileSync(outside, 'a file of this machine\n');
  const { r } = refusedSource((src) => symlinkSync(outside, join(src, 'src', 'leaked.txt')), /^\[S2-VENDOR\] cannot copy src\/leaked\.txt: a symbolic link that leaves the source of the tool — Instead: /);
  assert.ok(!r.stdout.includes(outside));
});

test('a link of the source into its .git directory, also behind another link, is S2-VENDOR', () => {
  refusedSource((src) => {
    mkdirSync(join(src, '.git'), { recursive: true });
    writeFileSync(join(src, 'notes.txt'), 'x\n');
    symlinkSync('../.git/HEAD', join(src, 'src', 'head.txt'));
  }, /^\[S2-VENDOR\] cannot copy src\/head\.txt: a symbolic link that leaves the source of the tool/);
  const outside = tempDir('square2-vendor-outside-');
  writeFileSync(join(outside, 'x.txt'), 'outside\n');
  refusedSource((src) => {
    symlinkSync(outside, join(src, 'outer'));
    symlinkSync('../outer/x.txt', join(src, 'src', 'chained.txt'));
  }, /^\[S2-VENDOR\] cannot copy src\/chained\.txt: a symbolic link that leaves the source of the tool/);
});

test('a link of the source that leads back to a directory above it is S2-VENDOR, with no endless walk', () => {
  refusedSource((src) => symlinkSync('..', join(src, 'src', 'loop')), /^\[S2-VENDOR\] cannot copy src\/loop: a symbolic link that leads back to a directory above it/);
});

test('a link of the source to a file inside the checkout is still replaced by that file', () => {
  const { src } = toolSource({ extra: (s) => symlinkSync('../LICENSE', join(s, 'src', 'LICENSE-link')) });
  const repo = consumer();
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(readFileSync(join(repo.root, TOOL, 'src', 'LICENSE-link'), 'utf8'), readFileSync(join(src, 'LICENSE'), 'utf8'));
});

test('a target that holds the marker and other entries is S2-VENDOR, naming up to five of them sorted, and nothing is removed', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  for (const name of ['z.txt', 'a.txt', 'm.txt', 'b.txt', 'c.txt', 'd.txt']) writeFileSync(join(repo.root, TOOL, name), 'mine\n');
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] tools\/square2 holds entries that vendor does not write \(a\.txt, b\.txt, c\.txt, d\.txt, m\.txt, \.\.\.\); nothing was removed/);
  assert.ok(existsSync(join(repo.root, TOOL, 'z.txt')));
  assert.ok(existsSync(join(repo.root, TOOL, 'src')));
});

/**
 * Run vendor in this process with one function of node:fs replaced.
 * @param {'rmSync' | 'renameSync' | 'readdirSync'} name
 * @param {(original: Function, args: unknown[]) => unknown} replacement
 * @param {() => Promise<unknown>} work
 */
async function withFs(name, replacement, work) {
  const original = /** @type {Function} */ (fs[name]);
  /** @type {any} */ (fs)[name] = (/** @type {unknown[]} */ ...args) => replacement(original, args);
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    /** @type {any} */ (fs)[name] = original;
    syncBuiltinESMExports();
  }
}

test('after the lock is written nothing is undone: an old copy that cannot be removed is one notice, and the exit code is 0', async () => {
  const first = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', first.src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const next = toolSource({ version: '9.9.9' });
  const eperm = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM', errno: -1 }); };
  const r = /** @type {Awaited<ReturnType<typeof cli>>} */ (await withFs('rmSync', (original, args) => (String(args[0]).includes('/tools/.square2.old-') ? eperm() : original(...args)),
    () => cli(['vendor', '--from', next.src, '--ref', 'HEAD'], { cwd: repo.root })));
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stderr, /^notice: tools\/\.square2\.old-[0-9a-f-]{36} could not be removed \(EPERM\); delete it by hand$/m);
  assert.equal(JSON.parse(readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8')).version, '9.9.9', shown(r));
  assert.equal(bin(['check'], { cwd: repo.root }).code, 0, 'the new copy matches the new lock');
});

test('before the lock is written a failure goes back; when the new copy cannot leave the target, the line says that it stays without its lock and where the old copy is', async () => {
  const first = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', first.src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const lock = readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8');
  const next = toolSource({ version: '9.9.9' });
  const fail = (/** @type {string} */ code) => { throw Object.assign(new Error(`${code}: failed`), { code, errno: -5 }); };
  const r = /** @type {Awaited<ReturnType<typeof cli>>} */ (await withFs('renameSync', (original, args) => {
    const [from, to] = args.map(String);
    if (to.endsWith('/.square2/lock.json')) fail('EIO');
    if (from.endsWith('/tools/square2') && to.includes('/tools/.square2.new-')) fail('EBUSY');
    return original(...args);
  }, () => cli(['vendor', '--from', next.src, '--ref', 'HEAD'], { cwd: repo.root })));
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot write the copy of the tool or its lock \(EIO\), and the way back failed too: the new copy stays in tools\/square2 without its lock, and the old copy is in tools\/\.square2\.old-[0-9a-f-]{36} — Instead: vendor again$/m);
  assert.doesNotMatch(r.stdout, /the old copy and the old lock stay/);
  assert.equal(readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8'), lock);
});

test('before the lock is written: when only the old copy cannot go back, the line names its directory and advises to move it back', async () => {
  const first = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', first.src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const lock = readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8');
  const next = toolSource({ version: '9.9.9' });
  const fail = (/** @type {string} */ code) => { throw Object.assign(new Error(`${code}: failed`), { code, errno: -5 }); };
  const r = /** @type {Awaited<ReturnType<typeof cli>>} */ (await withFs('renameSync', (original, args) => {
    const [from, to] = args.map(String);
    if (to.endsWith('/.square2/lock.json')) fail('EIO');
    if (from.includes('/tools/.square2.old-') && to.endsWith('/tools/square2')) fail('EBUSY');
    return original(...args);
  }, () => cli(['vendor', '--from', next.src, '--ref', 'HEAD'], { cwd: repo.root })));
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot write the copy of the tool or its lock \(EIO\), and the way back failed too: the old copy is in tools\/\.square2\.old-[0-9a-f-]{36} — Instead: move tools\/\.square2\.old-[0-9a-f-]{36} back to tools\/square2, or vendor again$/m);
  assert.equal(existsSync(join(repo.root, TOOL)), false, 'the target is free for the move');
  assert.equal(readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8'), lock);
});

test('a refused source leaves no directory that this run created; the version is read from the staged copy', () => {
  const outside = join(tempDir('square2-vendor-ver-'), 'version.mjs');
  writeFileSync(outside, "export const VERSION = '6.6.6';\n");
  const repo = simpleRepo((m) => { m.policy.vendored_path = 'tools/deep/square2'; });
  const { src } = toolSource({ extra: (s) => {
    fs.rmSync(join(s, 'src', 'base', 'version.mjs'));
    symlinkSync(outside, join(s, 'src', 'base', 'version.mjs'));
  } });
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot copy src\/base\/version\.mjs: a symbolic link that leaves the source of the tool/);
  assert.equal(existsSync(join(repo.root, 'tools')), false, 'tools/ and tools/deep/ are gone again');
  const noVersion = toolSource({ extra: (s) => writeFileSync(join(s, 'src', 'base', 'version.mjs'), 'export const OTHER = 1;\n') });
  const v = bin(['vendor', '--from', noVersion.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(v.code, 2, shown(v));
  assert.match(v.stdout, /^\[S2-VENDOR\] the source names no version in src\/base\/version\.mjs/);
  assert.equal(existsSync(join(repo.root, 'tools')), false);
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
});

test('a vendored path that cannot be read is S2-VENDOR naming the code, and nothing is removed', async () => {
  const { src } = toolSource();
  const repo = consumer();
  mkdirSync(join(repo.root, TOOL), { recursive: true });
  writeFileSync(join(repo.root, TOOL, 'x'), 'x');
  const denied = () => { throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES', errno: -13 }); };
  const r = /** @type {Awaited<ReturnType<typeof cli>>} */ (await withFs('readdirSync', (original, args) => (String(args[0]).endsWith('/tools/square2') ? denied() : original(...args)),
    () => cli(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root })));
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] the vendored path tools\/square2 cannot be read \(EACCES\); nothing was removed — Instead: /);
  assert.doesNotMatch(r.stderr, /^\s+at /m);
  assert.ok(existsSync(join(repo.root, TOOL, 'x')));
});

test('left-overs of a run that was killed beside the target are removed after the lock is written; other names stay', () => {
  const { src } = toolSource();
  const repo = consumer();
  const tools = join(repo.root, 'tools');
  for (const name of ['.square2.new-0123abcd-0000-4000-8000-0123456789ab', '.square2.old-0123abcd-0000-4000-8000-0123456789ab']) {
    mkdirSync(join(tools, name, 'src'), { recursive: true });
    writeFileSync(join(tools, name, 'src', 'x.mjs'), 'export {};\n');
  }
  mkdirSync(join(tools, '.square2.new-mine'));
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.deepEqual(readdirSync(tools).sort(), ['.square2.new-mine', 'square2']);
});

test('an interrupt during vendor removes the temporary clone and leaves no staging directory, and the process ends by the signal', async () => {
  const { src } = toolSource();
  const repo = consumer();
  const tmp = tempDir('square2-vendor-tmp-');
  const fakeBin = tempDir('square2-vendor-git-');
  const marker = join(fakeBin, 'cloning');
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(fakeBin, 'git'), `#!/bin/sh\ncase " $* " in *" clone "*) : > '${marker}'; exec sleep 60;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(fakeBin, 'git'), 0o755);
  const child = spawn(process.execPath, [BIN, 'vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root, stdio: 'ignore', env: { ...process.env, SQUARE2_TODAY: TODAY, TMPDIR: tmp, PATH: `${fakeBin}:${process.env.PATH}` } });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  const deadline = Date.now() + 30000;
  while (!existsSync(marker)) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('the clone never started');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  child.kill('SIGTERM');
  assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
  assert.deepEqual(readdirSync(tmp), [], 'the temporary clone is removed');
  assert.deepEqual(leftovers(repo.root), []);
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
});

test('a target that holds only names that vendor writes but no marker is S2-VENDOR, and the files of the consumer stay', () => {
  const { src } = toolSource();
  const repo = simpleRepo((m) => { m.policy.vendored_path = 'app'; });
  mkdirSync(join(repo.root, 'app', 'src'), { recursive: true });
  mkdirSync(join(repo.root, 'app', 'bin'), { recursive: true });
  writeFileSync(join(repo.root, 'app', 'src', 'mine.js'), 'export const mine = 1;\n');
  writeFileSync(join(repo.root, 'app', 'bin', 'run.sh'), '#!/bin/sh\necho mine\n');
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] app holds files and no earlier copy of the tool \(no \.square2-vendored\); nothing was removed — Instead: /);
  assert.equal(readFileSync(join(repo.root, 'app', 'src', 'mine.js'), 'utf8'), 'export const mine = 1;\n');
  assert.equal(readFileSync(join(repo.root, 'app', 'bin', 'run.sh'), 'utf8'), '#!/bin/sh\necho mine\n');
  assert.deepEqual(readdirSync(join(repo.root, 'app')).sort(), ['bin', 'src']);
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
});

test('a target with the marker and one other entry at its top is S2-VENDOR naming it, and nothing is removed', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  writeFileSync(join(repo.root, TOOL, 'notes.md'), 'mine\n');
  const before = readdirSync(join(repo.root, TOOL)).sort();
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] tools\/square2 holds entries that vendor does not write \(notes\.md\); nothing was removed/);
  assert.deepEqual(readdirSync(join(repo.root, TOOL)).sort(), before);
  assert.equal(readFileSync(join(repo.root, TOOL, 'notes.md'), 'utf8'), 'mine\n');
});

test('a first vendor whose lock cannot be written and whose way back fails says that the new copy stays without its lock', async () => {
  const { src } = toolSource();
  const repo = consumer();
  const fail = (/** @type {string} */ code) => { throw Object.assign(new Error(`${code}: failed`), { code, errno: -5 }); };
  const r = /** @type {Awaited<ReturnType<typeof cli>>} */ (await withFs('renameSync', (original, args) => {
    const [from, to] = args.map(String);
    if (to.endsWith('/.square2/lock.json')) fail('EIO');
    if (from.endsWith('/tools/square2') && to.includes('/tools/.square2.new-')) fail('EBUSY');
    return original(...args);
  }, () => cli(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root })));
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot write the copy of the tool or its lock \(EIO\), and the way back failed too: the new copy stays in tools\/square2 without its lock — Instead: vendor again$/m);
  assert.doesNotMatch(r.stdout, /the old copy/);
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
});
