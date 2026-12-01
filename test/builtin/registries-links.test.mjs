import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { tempDir } from '../support/model-fixture.mjs';
import { check } from '../../src/checks/builtin/registries.mjs';
import { checkContext, cleanup } from '../support/repo-fixture.mjs';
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
const systemError = (code) => Object.assign(new Error(`${code}: system error`), { code, errno: -1 });

/**
 * Replace functions of node:fs for the named imports of every module while fn runs.
 * @template T
 * @param {Partial<Record<'readdirSync' | 'rmSync' | 'chmodSync' | 'lstatSync' | 'realpathSync', (...args: any[]) => any>>} impls
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withFs(impls, fn) {
  const realNative = fs.realpathSync.native;
  const mocks = Object.entries(impls).map(([name, impl]) => mock.method(fs, /** @type {any} */ (name), impl));
  if (impls.realpathSync) /** @type {any} */ (fs.realpathSync).native = realNative;
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
}

/**
 * @param {string} dir
 * @param {() => Promise<void>} fn
 */
async function withTmpdir(dir, fn) {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
}

const LINK_LINE = 'is a symbolic link at or above a registry output, so generate would write outside what git can restore; nothing was run';

/** @param {string[]} outputs */
const addRegistry = (outputs) => (/** @type {Model} */ m) => withRegistries(m, (rs) => { rs.push(registry('reg-extra', { generator: { argv: ['node', '-e', '', '{out}'] }, outputs })); });

test('links to directories that only a wildcard reaches do not stop generate', async () => {
  const repo = registryRepo();
  mkdirSync(join(repo.root, '.venv/lib'), { recursive: true });
  writeFileSync(join(repo.root, '.venv/lib/site.py'), '');
  symlinkSync('lib', join(repo.root, '.venv/lib64'));
  mkdirSync(join(repo.root, 'node_modules/.pnpm/foo'), { recursive: true });
  writeFileSync(join(repo.root, 'node_modules/.pnpm/foo/index.js'), '');
  symlinkSync('.pnpm/foo', join(repo.root, 'node_modules/foo'));
  const r = await runGenerate(repo, { run: okRun, model: addRegistry(['**/*.gen.txt']) });
  assert.deepEqual(r.problems, []);
});

test('a link on the fixed part of an output glob stops generate, whether or not anything lies below it', async () => {
  for (const target of ['dir', 'nothing']) {
    const repo = registryRepo();
    symlinkSync(target === 'dir' ? tempDir('square2-victim-') : join(repo.root, 'absent'), join(repo.root, 'fixed'));
    const r = await runGenerate(repo, { run: neverRun, model: addRegistry(['fixed/new/*.json']) });
    assert.equal(r.problems[0], `[ARCH-REGISTRY] fixed ${LINK_LINE} — Instead: remove the link (rm -- fixed), then run square2 generate again`);
  }
});

test('a directory and a link whose names are no valid UTF-8 are walked and named', async () => {
  const repo = registryRepo();
  const rootBytes = Buffer.from(`${repo.root}/`);
  const dir = Buffer.concat([rootBytes, Buffer.from([0x62, 0xff])]);
  mkdirSync(dir);
  symlinkSync(tempDir('square2-victim-'), Buffer.concat([dir, Buffer.from('/x.lnk')]));
  const inDir = await runGenerate(repo, { run: neverRun, model: addRegistry(['*/*.lnk']) });
  assert.ok(inDir.problems[0]?.startsWith(`[ARCH-REGISTRY] "b�/x.lnk" ${LINK_LINE}`), inDir.problems[0]);
  const repo2 = registryRepo();
  writeFileSync(join(repo2.root, 'target.txt'), 'x');
  symlinkSync('target.txt', Buffer.concat([Buffer.from(`${repo2.root}/`), Buffer.from([0x63, 0xff]), Buffer.from('.lnk')]));
  const toFile = await runGenerate(repo2, { run: neverRun, model: addRegistry(['*.lnk']) });
  assert.ok(toFile.problems[0]?.startsWith(`[ARCH-REGISTRY] "c�.lnk" ${LINK_LINE}`), toFile.problems[0]);
});

test('the named link is the first in sorted order over all three places', async () => {
  const repo = registryRepo((m) => { m.files['a/x/y'] = 'tracked\n'; });
  rmSync(join(repo.root, 'a/x'), { recursive: true });
  symlinkSync(tempDir('square2-victim-'), join(repo.root, 'a/x'));
  symlinkSync(tempDir('square2-victim-'), join(repo.root, 'a-b'));
  const r = await runGenerate(repo, { run: neverRun, model: addRegistry(['a/*/y', 'a-b/*']) });
  assert.ok(r.problems[0]?.startsWith(`[ARCH-REGISTRY] a-b ${LINK_LINE}`), r.problems[0]);
  rmSync(join(repo.root, 'a-b'));
  const second = await runGenerate(repo, { run: neverRun, model: addRegistry(['a/*/y', 'a-b/*']) });
  assert.ok(second.problems[0]?.startsWith(`[ARCH-REGISTRY] a/x ${LINK_LINE}`), second.problems[0]);
});

test('the fix text: a tracked link at an output path is removed with git rm', async () => {
  const repo = registryRepo();
  mkdirSync(join(repo.root, 'lnk'));
  symlinkSync('../gen/source.txt', join(repo.root, 'lnk/a.txt'));
  repo.git(['add', 'lnk/a.txt']);
  repo.commit('link');
  const r = await runGenerate(repo, { run: neverRun, model: addRegistry(['lnk/*.txt']) });
  assert.equal(r.problems[0], `[ARCH-REGISTRY] lnk/a.txt ${LINK_LINE} — Instead: remove the tracked link (git rm -- ':(literal)lnk/a.txt'), then run square2 generate again`);
});

test('the fix text: a link that replaced a directory with tracked files is removed and the files restored', async () => {
  const repo = registryRepo();
  rmSync(join(repo.root, 'out'), { recursive: true });
  symlinkSync(tempDir('square2-victim-'), join(repo.root, 'out'));
  const r = await runGenerate(repo, { run: neverRun });
  assert.equal(r.problems[0], `[ARCH-REGISTRY] out ${LINK_LINE} — Instead: remove the link (rm -- out) and restore what git tracks there (git checkout -- ':(literal)out'), then run square2 generate again`);
});

test('the fix text: a link that replaced a tracked regular file is removed and the file restored', async () => {
  const repo = registryRepo();
  rmSync(join(repo.root, 'summary/count.txt'));
  symlinkSync('../gen/source.txt', join(repo.root, 'summary/count.txt'));
  const r = await runGenerate(repo, { run: neverRun });
  assert.equal(r.problems[0], `[ARCH-REGISTRY] summary/count.txt ${LINK_LINE} — Instead: remove the link (rm -- summary/count.txt) and restore what git tracks there (git checkout -- ':(literal)summary/count.txt'), then run square2 generate again`);
});

test('an output glob is refused when one of its examples is the git directory or below it', async () => {
  for (const glob of ['.git/x', '.GIT/x', '{.git,docs}/hooks/pre-commit', '.g[i]t/x', '{.git/hooks/pre-commit,**/*.txt}', '{.git,*}/x']) {
    const r = await runGenerate(registryRepo(), { run: neverRun, model: addRegistry([glob]) });
    assert.equal(r.problems[0], `[ARCH-REGISTRY] .square2/architecture.json registries/reg-extra output "${glob}" lies below .git; nothing was run — Instead: remove the output from registry reg-extra, then run square2 generate again`, glob);
  }
  for (const glob of ['**/*.txt', '*/x', '*t/*.txt', '[a-zA-Z0-9._-]+/*.json', 'docs/.git-keep', '.github/x']) {
    const r = await runGenerate(registryRepo(), { run: okRun, model: addRegistry([glob]) });
    assert.ok(!r.problems.some((l) => l.includes('lies below .git')), `${glob}: ${r.problems.join('\n')}`);
  }
});

test('two registries that name the git directory give the same line in both orders of the model', async () => {
  const repo = registryRepo();
  /** @type {string[][]} */
  const lines = [];
  for (const reverse of [false, true]) {
    const r = await runGenerate(repo, {
      run: neverRun,
      model: (m) => withRegistries(m, (rs) => {
        const two = [
          registry('reg-g1', { generator: { argv: ['node', '-e', '', '{out}'] }, outputs: ['.git/a'] }),
          registry('reg-g2', { generator: { argv: ['node', '-e', '', '{out}'] }, outputs: ['.git/b'] }),
        ];
        rs.push(...(reverse ? two.reverse() : two));
      }),
    });
    lines.push(r.problems);
  }
  assert.deepEqual(lines[0], lines[1]);
  assert.match(lines[0]?.[0] ?? '', /registries\/reg-g1 output "\.git\/a"/);
});

test('the messages about the temporary directory hold no absolute path', async () => {
  const repo = registryRepo();
  const missing = join(tempDir('square2-tmp-'), 'absent');
  const file = join(tempDir('square2-tmp-'), 'file');
  writeFileSync(file, 'x');
  mkdirSync(join(repo.root, 'tmp'));
  for (const dir of [missing, file, join(repo.root, 'tmp')]) {
    await withTmpdir(dir, async () => {
      const err = await rejectsWith(() => runCheck(repo), 'S2-TOOL');
      assert.match(err.message, /the temporary directory \(TMPDIR\)/);
      assert.ok(!err.message.includes('/'), err.message);
    });
  }
});

test('a root that cannot be resolved is S2-TOOL', async () => {
  const repo = registryRepo();
  const ctx = await checkContext(repo, { ids: ['ARCH-REGISTRY'] });
  const real = fs.realpathSync;
  const err = await withFs({
    realpathSync: (/** @type {any} */ p, /** @type {any} */ o) => {
      if (String(p) === repo.root) throw systemError('ELOOP');
      return real(p, o);
    },
  }, () => rejectsWith(() => check.check(ctx), 'S2-TOOL'));
  assert.match(err.message, /the root of the tree cannot be resolved \(ELOOP\)/);
  assert.ok(!err.message.includes(repo.root));
});

test('the walk never reads a directory named .git', async () => {
  const repo = registryRepo();
  symlinkSync(tempDir('square2-victim-'), join(repo.root, '.git/hooks/x.gen.txt'));
  /** @type {string[]} */
  const read = [];
  const real = fs.readdirSync;
  const r = await withFs({ readdirSync: (/** @type {any} */ p, /** @type {any} */ o) => { read.push(String(p)); return real(p, o); } }, () => runGenerate(repo, { run: okRun, model: addRegistry(['**/*.gen.txt']) }));
  assert.deepEqual(r.problems, []);
  assert.ok(read.includes(repo.root), 'the walk ran');
  assert.deepEqual(read.filter((p) => p.includes('/.git')), []);
});

test('a temporary directory that cannot be removed gives one notice', async () => {
  const tmp = tempDir('square2-tmp-');
  const repo = registryRepo();
  const real = fs.rmSync;
  await withTmpdir(tmp, async () => {
    const res = await withFs({
      rmSync: (/** @type {any} */ p, /** @type {any} */ o) => {
        if (String(p).includes('square2-registries-')) throw systemError('EBUSY');
        return real(p, o);
      },
    }, () => runCheck(repo));
    assert.equal(res.notices.filter((n) => n.includes('could not be removed completely')).length, 1, res.notices.join('\n'));
  });
  assert.equal(readdirSync(tmp).length, 1);
});

test('a path that gives ENAMETOOLONG is no tracked regular file', async () => {
  const repo = registryRepo();
  const target = join(repo.root, 'out/item-0.txt');
  const real = fs.lstatSync;
  const res = await withFs({
    lstatSync: (/** @type {any} */ p, /** @type {any} */ o) => {
      if (String(p) === target) throw systemError('ENAMETOOLONG');
      return real(p, o);
    },
  }, () => runCheck(repo));
  assert.equal(res.findings.find((f) => f.path === 'out/item-0.txt')?.subject, 'output of registry reg-zeta-items is no tracked regular file', res.lines.join('\n'));
});

test('the directories of the temporary directory are made writable before the removal', async () => {
  const repo = registryRepo();
  /** @type {string[]} */
  const events = [];
  const realChmod = fs.chmodSync;
  const realRm = fs.rmSync;
  await withFs({
    chmodSync: (/** @type {any} */ p, /** @type {any} */ m) => { if (String(p).includes('square2-registries-')) events.push(`chmod ${String(p).replace(/^.*square2-registries-[^/]*/, '<base>')}`); return realChmod(p, m); },
    rmSync: (/** @type {any} */ p, /** @type {any} */ o) => { if (String(p).includes('square2-registries-')) events.push('rm'); return realRm(p, o); },
  }, () => runCheck(repo));
  const rm = events.indexOf('rm');
  assert.ok(rm > 0, events.join('\n'));
  assert.ok(events.slice(0, rm).includes('chmod <base>'), events.join('\n'));
  assert.ok(events.slice(0, rm).includes('chmod <base>/0'), events.join('\n'));
});
