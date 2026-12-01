import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { NOTICE_LINE_LIMIT } from '../../src/checks/builtin/registries.mjs';
import { git as fixtureGit, tempDir } from '../support/model-fixture.mjs';
import { cleanup } from '../support/repo-fixture.mjs';
import { registry, registryRepo, runCheck, runGenerate } from '../support/registry-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/model/load.mjs').Model} Model */
/** @typedef {import('../../src/base/process.mjs').Run} Run */

/**
 * @param {Model} m
 * @param {(registries: any[]) => void} change
 * @returns {Model}
 */
function withRegistries(m, change) {
  const arch = structuredClone(/** @type {any} */ (m.architecture));
  change(arch.registries);
  return { ...m, architecture: arch };
}

/** @param {() => Promise<unknown>} fn @param {string} code @returns {Promise<ToolError>} */
async function rejectsWith(fn, code) {
  /** @type {unknown} */
  let caught;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ToolError, `expected ToolError ${code}, got ${caught instanceof Error ? caught.stack : String(caught)}`);
  assert.equal(caught.code, code, caught.message);
  return caught;
}

/** @type {Run} */
const neverRun = async () => { throw new Error('no program may start'); };

/** @type {Run} */
const okRun = async () => ({ code: 0, signal: null, stdout: '', stderr: '' });

/** @param {string} code */
const writer = (code) => ['node', '-e', `const fs=require('fs');const path=require('path');const o=process.argv[1];const w=(p,t)=>{fs.mkdirSync(path.dirname(path.join(o,p)),{recursive:true});fs.writeFileSync(path.join(o,p),t)};${code}`, '{out}'];

/**
 * Replace a function of node:fs for the named imports of every module while fn runs.
 * @template T
 * @param {'readdirSync' | 'copyFileSync'} name
 * @param {(...args: any[]) => any} impl
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withFs(name, impl, fn) {
  const m = mock.method(fs, name, impl);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
}

/** @param {string} code */
const systemError = (code) => Object.assign(new Error(`${code}: system error`), { code, errno: -1 });

test('a generator that waited for a place and then died from another signal is a finding, not a time limit', async () => {
  /** @type {Run} */
  const slowDeath = async () => {
    await new Promise((r) => setTimeout(r, 1300));
    return { code: null, signal: 'SIGSEGV', stdout: '', stderr: '' };
  };
  const res = await runCheck(registryRepo(), { run: slowDeath, model: (m) => withRegistries(m, (rs) => { rs[1].generator.timeout_s = 1; }) });
  assert.ok(res.findings.some((f) => f.message === 'registry reg-zeta-items: the generator failed (stopped by SIGSEGV) with a temporary output directory that check removes: node gen/items.mjs --out-root {out}'), res.lines.join('\n'));
});

test('a generator that catches the signal of the time limit and exits with a number is S2-TOOL', { timeout: 60_000 }, async () => {
  for (const code of [0, 3]) {
    const err = await rejectsWith(() => runCheck(registryRepo(), { model: (m) => withRegistries(m, (rs) => { rs[1].generator = { argv: ['node', '-e', `process.on('SIGTERM', () => process.exit(${code})); setInterval(() => {}, 1000)`, '{out}'], timeout_s: 1 }; }) }), 'S2-TOOL');
    assert.match(err.message, /^registry reg-zeta-items: the generator was stopped at its time limit of 1 s: node -e/);
  }
});

test('a run result with timedOut is the time limit, whatever its exit code', async () => {
  const err = await rejectsWith(() => runCheck(registryRepo(), { run: async () => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: true }) }), 'S2-TOOL');
  assert.match(err.message, /time limit of 900 s/);
});

test('generate refuses a link that git ignores at a path an output matches', async () => {
  const repo = registryRepo();
  writeFileSync(join(repo.root, '.gitignore'), `${readFileSync(join(repo.root, '.gitignore'), 'utf8')}w/cache.txt\n`);
  const victim = join(tempDir('square2-victim-'), 'victim.txt');
  writeFileSync(victim, 'keep\n');
  mkdirSync(join(repo.root, 'w'));
  symlinkSync(victim, join(repo.root, 'w/cache.txt'));
  assert.equal(repo.git(['status', '--porcelain', '--', 'w']), '', 'git ignores the link');
  const r = await runGenerate(repo, { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-w', { generator: { argv: writer("w('w/cache.txt','x')") }, outputs: ['w/*.txt'] })); }) });
  assert.equal(r.problems.length, 1);
  assert.ok(r.problems[0]?.startsWith('[ARCH-REGISTRY] w/cache.txt is a symbolic link'), r.problems[0]);
  assert.match(r.problems[0] ?? '', /Instead: remove the link \(rm -- w\/cache\.txt\)/);
  assert.equal(readFileSync(victim, 'utf8'), 'keep\n');
});

test('generate refuses a link inside a nested repository', async () => {
  const repo = registryRepo();
  const outside = tempDir('square2-victim-');
  mkdirSync(join(repo.root, 'nest'));
  fixtureGit(join(repo.root, 'nest'), ['init', '-q']);
  symlinkSync(outside, join(repo.root, 'nest/out'));
  const r = await runGenerate(repo, { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-nest', { generator: { argv: writer("w('nest/out/a.txt','x')") }, outputs: ['nest/out/*.txt'] })); }) });
  assert.ok(r.problems[0]?.startsWith('[ARCH-REGISTRY] nest/out is a symbolic link'), r.problems[0]);
  assert.deepEqual(readdirSync(outside), []);
});

test('generate names a link to itself above an output, without an absolute path', async () => {
  const repo = registryRepo();
  symlinkSync('loop', join(repo.root, 'loop'));
  const r = await runGenerate(repo, { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-loop', { generator: { argv: writer("w('loop/a.txt','x')") }, outputs: ['loop/*.txt'] })); }) });
  assert.equal(r.problems.length, 1);
  assert.ok(r.problems[0]?.startsWith('[ARCH-REGISTRY] loop is a symbolic link'), r.problems[0]);
  assert.ok(!r.problems[0]?.includes(repo.root), r.problems[0]);
});

test('a tracked link to a regular file does not stop generate when an output glob starts with a wildcard', async () => {
  const repo = registryRepo((m) => { m.files['README.md'] = '# readme\n'; });
  symlinkSync('README.md', join(repo.root, 'LINK.md'));
  repo.git(['add', 'LINK.md']);
  repo.commit('link');
  const r = await runGenerate(repo, { run: okRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-gen', { generator: { argv: writer("w('a.gen.txt','x')") }, outputs: ['**/*.gen.txt'] })); }) });
  assert.deepEqual(r.problems, []);
});

test('of two links the first in sorted order is named; a tracked link is replaced by a directory', async () => {
  const repo = registryRepo();
  symlinkSync(tempDir('square2-victim-'), join(repo.root, 'b-link'));
  symlinkSync(tempDir('square2-victim-'), join(repo.root, 'a-link'));
  repo.git(['add', 'a-link', 'b-link']);
  repo.commit('links');
  const r = await runGenerate(repo, { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-ab', { generator: { argv: writer("w('a-link/x.txt','x')") }, outputs: ['b-link/*.txt', 'a-link/*.txt'] })); }) });
  assert.equal(r.problems[0], "[ARCH-REGISTRY] a-link is a symbolic link at or above a registry output, so generate would write outside what git can restore; nothing was run — Instead: replace the tracked link with a directory (git rm -- ':(literal)a-link', then mkdir -- a-link), then run square2 generate again");
});

test('the scan for links does not walk a tree outside the outputs', async () => {
  const repo = registryRepo();
  for (let d = 0; d < 20; d++) {
    mkdirSync(join(repo.root, 'big', String(d)), { recursive: true });
    for (let f = 0; f < 1000; f++) writeFileSync(join(repo.root, 'big', String(d), `${f}.txt`), '');
  }
  /** @type {string[]} */
  const read = [];
  const real = fs.readdirSync;
  const r = await withFs('readdirSync', (/** @type {any} */ path, /** @type {any} */ opts) => { read.push(String(path)); return real(path, opts); }, () => runGenerate(repo, { run: okRun }));
  assert.deepEqual(r.problems, []);
  assert.ok(read.includes(repo.root), 'the root was read');
  assert.deepEqual(read.filter((p) => p.includes(`${repo.root}/big`)), []);
});

test('a directory that the scan cannot read is skipped', async () => {
  const repo = registryRepo();
  const real = fs.readdirSync;
  /** @type {string[]} */
  const refused = [];
  const r = await withFs('readdirSync', (/** @type {any} */ path, /** @type {any} */ opts) => {
    if (String(path) === join(repo.root, 'out')) {
      refused.push(String(path));
      throw systemError('EACCES');
    }
    return real(path, opts);
  }, () => runGenerate(repo, { run: okRun }));
  assert.deepEqual(r.problems, []);
  assert.equal(refused.length, 1, 'the scan tried the directory');
});

test('fresh files of two producers that cannot lie in one directory: one finding, the reader does not run, its dependents get a notice', async () => {
  for (const [fileBy, dirBy] of [['reg-a', 'reg-b'], ['reg-b', 'reg-a']]) {
    const res = await runCheck(registryRepo(), {
      model: (m) => withRegistries(m, (rs) => {
        rs.splice(0, rs.length,
          registry(fileBy, { generator: { argv: writer("w('g/x','file\\n')") }, outputs: ['g/x'] }),
          registry(dirBy, { generator: { argv: writer("w('g/x/y','below\\n')") }, outputs: ['g/x/**'] }),
          registry('reg-c', { generator: { argv: [...writer("w('c/c.txt','c')"), 'reg-c-ran'] }, outputs: ['c/*.txt'], after: ['reg-a', 'reg-b'], inputs: 'out' }),
          registry('reg-d', { generator: { argv: [...writer("w('d/d.txt','d')"), 'reg-d-ran'] }, outputs: ['d/*.txt'], after: ['reg-c'], inputs: 'out' }));
      }),
    });
    const clash = res.findings.filter((f) => f.subject === 'fresh files that registry reg-c reads cannot lie in one directory');
    assert.equal(clash.length, 1, res.lines.join('\n'));
    assert.equal(clash[0]?.path, '.square2/architecture.json');
    assert.equal(clash[0]?.message, `registry reg-c: registry ${fileBy} produces the file g/x and registry ${dirBy} produces files below it, so their fresh files cannot lie in one directory; registry reg-c was not run`);
    assert.ok(res.notices.includes('registry reg-d: not run, because registry reg-c, which it comes after, failed'), res.notices.join('\n'));
    assert.deepEqual(res.calls.filter((c) => c.argv.includes('reg-c-ran') || c.argv.includes('reg-d-ran')), []);
  }
});

test('a system error of the copy is S2-TOOL with the registry and a repository path, never the temporary directory', async () => {
  const tmp = tempDir('square2-tmp-');
  const repo = registryRepo();
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const err = await withFs('copyFileSync', () => { throw systemError('ENOSPC'); }, () => rejectsWith(() => runCheck(repo), 'S2-TOOL'));
    assert.match(err.message, /^registry reg-alpha-summary: cannot copy out\/item-0\.txt of registry reg-zeta-items in its temporary output directory \(ENOSPC\)$/);
    assert.ok(!err.message.includes(tmp));
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
});

test('a directory without write permission that a generator leaves is removed with the rest', async () => {
  const tmp = tempDir('square2-tmp-');
  const repo = registryRepo();
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const res = await runCheck(repo, { model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-ro', { generator: { argv: writer("w('ro/a/x.txt','x');fs.chmodSync(path.join(o,'ro/a'),0o500);fs.chmodSync(path.join(o,'ro'),0o500)") }, outputs: ['ro/**'] })); }) });
    assert.ok(res.findings.length > 0);
    assert.deepEqual(readdirSync(tmp), []);
    assert.ok(!res.notices.some((n) => n.includes('could not be removed')), res.notices.join('\n'));
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
});

test('a tracked output below a link to itself is no tracked regular file', async () => {
  const repo = registryRepo();
  renameSync(join(repo.root, 'out'), join(tempDir('square2-moved-'), 'out'));
  symlinkSync('out', join(repo.root, 'out'));
  const res = await runCheck(repo);
  const f = res.findings.find((x) => x.path === 'out/item-0.txt');
  assert.equal(f?.subject, 'output of registry reg-zeta-items is no tracked regular file', res.lines.join('\n'));
  assert.ok(!res.lines.some((l) => l.includes(repo.root)));
});

test('an output glob that names the git directory in its first segment stops generate; others do not', async () => {
  for (const glob of ['{.git,docs}/hooks/pre-commit', '.g[i]t/x', '.GIT/x']) {
    const r = await runGenerate(registryRepo(), { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-git', { generator: { argv: writer("w('x','x')") }, outputs: [glob] })); }) });
    assert.equal(r.problems[0], `[ARCH-REGISTRY] .square2/architecture.json registries/reg-git output "${glob}" lies below .git; nothing was run — Instead: remove the output from registry reg-git, then run square2 generate again`);
  }
  for (const glob of ['**/*.txt', '*/x', 'docs/.git-keep']) {
    const r = await runGenerate(registryRepo(), { run: okRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-free', { generator: { argv: writer("w('x','x')") }, outputs: [glob] })); }) });
    assert.ok(!r.problems.some((l) => l.includes('lies below .git')), `${glob}: ${r.problems.join('\n')}`);
  }
});

test('a produced path .GIT/x is a path below .git', async () => {
  const res = await runCheck(registryRepo(), { model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-odd', { generator: { argv: writer("w('.GIT/x','x')") }, outputs: ['*.txt'] })); }) });
  assert.ok(res.findings.some((f) => f.subject === 'registry reg-odd produced a path below .git' && f.message === 'registry reg-odd produced ".GIT/x", which lies below .git'), res.lines.join('\n'));
});

test('a produced name that is not in NFC is a name problem', async () => {
  const nfd = 'n/café.txt';
  const repo = registryRepo((m) => { m.files['n/café.txt'] = 'x'; });
  const res = await runCheck(repo, { model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-n', { generator: { argv: writer(`w(${JSON.stringify(nfd)},'x')`) }, outputs: ['n/*.txt'] })); }) });
  const f = res.findings.find((x) => x.subject === 'registry reg-n produced a name that is no repository path');
  assert.equal(f?.message, `registry reg-n produced ${JSON.stringify(nfd)}, which is no normalised repository path`);
  assert.ok(!res.findings.some((x) => x.path === 'n/café.txt' && x.subject.includes('differs')), res.lines.join('\n'));
});

test('only an error of the operating system means that a program could not start', async () => {
  const typeError = Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' });
  await assert.rejects(runCheck(registryRepo(), { run: async () => { throw typeError; } }), (err) => err === typeError);
  const missing = await runCheck(registryRepo(), { run: async () => { throw systemError('ENOENT'); } });
  assert.ok(missing.findings.some((f) => /the generator failed \(cannot start \(ENOENT\)\)/.test(f.message ?? '')));
});

test('a program that printed more than the output limit is a finding that says so', async () => {
  const big = Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  const res = await runCheck(registryRepo(), { run: async () => { throw big; } });
  assert.ok(res.findings.some((f) => f.message === 'registry reg-zeta-items: the generator failed (printed more than the output limit) with a temporary output directory that check removes: node gen/items.mjs --out-root {out}'), res.lines.join('\n'));
  assert.ok(!res.lines.some((l) => l.includes('cannot start')));
});

test('only the cycle error of the generation order is S2-MODEL; another error is not caught', async () => {
  await rejectsWith(() => runCheck(registryRepo(), { model: (m) => withRegistries(m, (rs) => { rs[1].after = ['reg-alpha-summary']; rs[1].inputs = 'out'; }) }), 'S2-MODEL');
  await assert.rejects(runCheck(registryRepo(), { model: (m) => withRegistries(m, (rs) => { rs[0].after = 5; }) }), (err) => err instanceof TypeError);
});

test('lines of standard error reach notice as they are, cut at the limit', async () => {
  const long = 'x'.repeat(10_000);
  /** @type {Run} */
  const failing = async () => ({ code: 2, signal: null, stdout: '', stderr: `a\\b\u0007c\n${long}\n` });
  const cut = `registry reg-zeta-items: ${'x'.repeat(NOTICE_LINE_LIMIT)} [cut at ${NOTICE_LINE_LIMIT} characters]`;
  assert.equal(NOTICE_LINE_LIMIT, 500);
  const res = await runCheck(registryRepo(), { run: failing });
  assert.ok(res.notices.includes('registry reg-zeta-items: a\\b\u0007c'), res.notices.join('\n'));
  assert.ok(res.notices.includes(cut));
  const g = await runGenerate(registryRepo(), { run: failing });
  assert.deepEqual(g.notices, ['registry reg-zeta-items: a\\b\u0007c', cut]);
});

test('the temporary directory of a failed copy is removed too', async () => {
  const tmp = tempDir('square2-tmp-');
  const repo = registryRepo();
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    await withFs('copyFileSync', () => { throw systemError('EIO'); }, () => rejectsWith(() => runCheck(repo), 'S2-TOOL'));
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
});
