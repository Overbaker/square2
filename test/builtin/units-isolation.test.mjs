import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run as realRun } from '../../src/base/process.mjs';
import { check as units, PNPM_ENV, PNPM_LIST, PNPM_OPTIONS, UV_ARGS } from '../../src/checks/builtin/units.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny, toolRun } from '../support/repo-fixture.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

/** @type {string[]} */
const temps = [];
after(() => {
  cleanup();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * @typedef {{ argv: string[], opts: import('../../src/base/process.mjs').RunOptions }} Seen
 * @param {Seen[]} seen
 * @param {import('../../src/base/process.mjs').Run} [inner]
 * @returns {import('../../src/base/process.mjs').Run}
 */
function recording(seen, inner = toolRun([])) {
  return (argv, opts) => {
    seen.push({ argv: [...argv], opts });
    return inner(argv, opts);
  };
}

test('pnpm starts without the hook files of the tree and without the network of Corepack; uv without configuration', { skip: missingAny('pnpm', 'uv', 'tsc') }, async () => {
  const repo = archRepo();
  /** @type {Seen[]} */
  const seen = [];
  assert.deepEqual((await units.check(await checkContext(repo, { run: recording(seen) }))).findings, []);
  const pnpm = seen.filter((s) => s.argv[0] === 'pnpm');
  assert.equal(pnpm.length, 1);
  const argv = /** @type {string[]} */ (pnpm[0]?.argv);
  assert.deepEqual(argv.slice(0, 4), ['pnpm', '--config.ignore-pnpmfile=true', '--config.manage-package-manager-versions=false', '--config.offline=true']);
  assert.match(String(argv[4]), /^--config\.store-dir=/);
  assert.deepEqual(argv.slice(5), ['ls', '-r', '--depth', '-1', '--json']);
  const store = String(argv[4]).slice('--config.store-dir='.length);
  assert.ok(isAbsolute(store), store);
  assert.ok(!store.startsWith(`${realpathSync(repo.root)}/`), 'the store lies outside the tree');
  assert.ok(!existsSync(store), 'the store is removed afterwards');
  assert.deepEqual(pnpm[0]?.opts.extraEnv, { COREPACK_ENABLE_NETWORK: '0', npm_config_manage_package_manager_versions: 'false' });
  assert.deepEqual([...PNPM_OPTIONS], ['--config.ignore-pnpmfile=true', '--config.manage-package-manager-versions=false', '--config.offline=true']);
  assert.deepEqual([...PNPM_LIST], ['ls', '-r', '--depth', '-1', '--json']);
  assert.deepEqual({ ...PNPM_ENV }, { COREPACK_ENABLE_NETWORK: '0', npm_config_manage_package_manager_versions: 'false' });
  const uv = seen.filter((s) => s.argv[0]?.endsWith('uv'));
  assert.deepEqual(uv[0]?.argv.slice(1), ['workspace', 'list', '--paths', '--no-config']);
  assert.deepEqual([...UV_ARGS], ['workspace', 'list', '--paths', '--no-config']);
});

test('a .pnpmfile.cjs of the tree, and the pnpmfile that .npmrc names, are not run', { skip: missingAny('pnpm', 'uv') }, async () => {
  const marks = mkdtempSync(join(tmpdir(), 'square2-pnpmfile-'));
  temps.push(marks);
  const hook = (/** @type {string} */ name) => `require('node:fs').writeFileSync(${JSON.stringify(join(marks, name))}, 'ran');\nmodule.exports = { hooks: {} };\n`;
  const repo = archRepo((m) => { m.files['.pnpmfile.cjs'] = hook('default'); });
  const control = await realRun(['pnpm', 'ls', '-r', '--depth', '-1', '--json'], { cwd: repo.root, timeoutMs: 120_000, extraEnv: { ...PNPM_ENV } });
  assert.equal(control.code, 0, control.stderr);
  assert.ok(existsSync(join(marks, 'default')), 'without the option pnpm runs the hook file');
  rmSync(join(marks, 'default'));
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings, []);
  assert.ok(!existsSync(join(marks, 'default')), 'the check ran the hook file');
  repo.put('.npmrc', 'pnpmfile=hooks/setup.cjs\n');
  repo.put('hooks/setup.cjs', hook('named'));
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings, []);
  assert.ok(!existsSync(join(marks, 'named')), 'the check ran the pnpmfile that .npmrc names');
});

test('a pnpm version that Corepack cannot fetch is S2-TOOL that names the version of packageManager', { skip: missingAny('uv') }, async () => {
  const repo = archRepo((m) => { m.files['package.json'] = '{"name":"fixture-root","private":true,"packageManager":"pnpm@9.1.0+sha512.abc"}\n'; });
  const corepack = { code: 1, signal: null, stdout: '', stderr: "! Corepack is about to download https://registry.npmjs.org/pnpm/-/pnpm-9.1.0.tgz\nNetwork access disabled by the environment; can't reach https://registry.npmjs.org/pnpm/-/pnpm-9.1.0.tgz\n" };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', corepack, []) })), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-TOOL');
    assert.match(e.message, /exited 1$/);
    assert.equal(e.instead, 'install pnpm 9.1.0, the version that packageManager of package.json names, so that it runs without the network');
    return true;
  });
  const told = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', corepack, []) });
  await assert.rejects(units.check(told), (e) => e instanceof ToolError && e.code === 'S2-TOOL');
  assert.deepEqual(told.notices, ['pnpm ls -r --depth -1 --json: ! Corepack is about to download https://registry.npmjs.org/pnpm/-/pnpm-9.1.0.tgz', "pnpm ls -r --depth -1 --json: Network access disabled by the environment; can't reach https://registry.npmjs.org/pnpm/-/pnpm-9.1.0.tgz"]);
  const broken = { code: 1, signal: null, stdout: '', stderr: 'ERR_PNPM_BROKEN the workspace is broken\n' };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', broken, []) })), (e) => e instanceof ToolError && e.code === 'S2-TOOL' && e.instead === 'install pnpm and fix the workspace in .');
});

test('the pnpmfile that pnpm-workspace.yaml names is not run', { skip: missingAny('pnpm', 'uv') }, async () => {
  const marks = mkdtempSync(join(tmpdir(), 'square2-pnpmfile-'));
  temps.push(marks);
  const repo = archRepo((m) => {
    m.files['pnpm-workspace.yaml'] = 'packages:\n  - packages/*\npnpmfile: hooks/setup.cjs\n';
    m.files['hooks/setup.cjs'] = `require('node:fs').writeFileSync(${JSON.stringify(join(marks, 'workspace'))}, 'ran');\nmodule.exports = { hooks: {} };\n`;
  });
  const control = await realRun(['pnpm', 'ls', '-r', '--depth', '-1', '--json'], { cwd: repo.root, timeoutMs: 120_000, extraEnv: { ...PNPM_ENV } });
  assert.equal(control.code, 0, control.stderr);
  assert.ok(existsSync(join(marks, 'workspace')), 'without the option pnpm runs the hook file that pnpm-workspace.yaml names');
  rmSync(join(marks, 'workspace'));
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings, []);
  assert.ok(!existsSync(join(marks, 'workspace')), 'the check ran the hook file that pnpm-workspace.yaml names');
});

test('uv reads no configuration file of the tree', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.files['uv.toml'] = 'required-version = ">=99.0.0"\n'; });
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings, []);
});

test('a relative root and a relative model root: every program and directory given to run is absolute', { skip: missingAny('pnpm', 'uv', 'tsc') }, async () => {
  const repo = archRepo();
  const rel = relative(process.cwd(), repo.root);
  assert.ok(!isAbsolute(rel));
  /** @type {Seen[]} */
  const seen = [];
  const ctx = await checkContext(repo, { run: recording(seen), model: (m) => ({ ...m, root: rel }) });
  ctx.root = rel;
  assert.deepEqual((await units.check(ctx)).findings, []);
  assert.ok(seen.length >= 3);
  for (const s of seen) {
    assert.ok(isAbsolute(s.opts.cwd), s.opts.cwd);
    assert.ok(isAbsolute(/** @type {string} */ (s.argv[0])) || !s.argv[0]?.includes('/'), s.argv[0]);
  }
  const tsc = seen.filter((s) => s.argv[0]?.endsWith('tsc')).map((s) => s.argv[0]);
  assert.equal(tsc[0], join(realpathSync(repo.root), 'node_modules', '.bin', 'tsc'));
});

test('tsc comes from the repository of the model when the checked tree has no node_modules', { skip: (existsSync(join(REPO, 'node_modules', '.bin', 'tsc')) ? false : 'this repository has no node_modules/.bin/tsc') }, async () => {
  const repo = archRepo();
  /** @type {Seen[]} */
  const seen = [];
  const ctx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: recording(seen, realRun), model: (m) => ({ ...m, root: REPO }) });
  assert.deepEqual((await units.check(ctx)).findings, []);
  assert.deepEqual(seen.map((s) => s.argv[0]), [join(realpathSync(REPO), 'node_modules', '.bin', 'tsc')]);
});

test('tsc comes from ctx.resolveBin first when the context has it', { skip: missingAny('tsc') || (existsSync(join(REPO, 'node_modules', 'typescript', 'bin', 'tsc')) ? false : 'this repository has no typescript') }, async () => {
  const repo = archRepo();
  /** @type {Seen[]} */
  const seen = [];
  /** @type {string[][]} */
  const asked = [];
  const ctx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: recording(seen, realRun) });
  ctx.resolveBin = (name, pkg) => {
    asked.push([name, pkg]);
    return [process.execPath, join(REPO, 'node_modules', 'typescript', 'bin', 'tsc')];
  };
  assert.deepEqual((await units.check(ctx)).findings, []);
  assert.deepEqual(asked, [['tsc', 'typescript']]);
  assert.deepEqual(seen.map((s) => s.argv.slice(0, 3)), [[process.execPath, join(REPO, 'node_modules', 'typescript', 'bin', 'tsc'), '-b']]);
});
