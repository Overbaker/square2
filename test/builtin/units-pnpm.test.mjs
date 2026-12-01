import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run as realRun } from '../../src/base/process.mjs';
import { check as units } from '../../src/checks/builtin/units.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny, spawnError, toolRun } from '../support/repo-fixture.mjs';

/** A registry on 127.0.0.1 that answers 404 to every request and counts its connections. */
const registry = { connections: 0, requests: /** @type {string[]} */ ([]), url: '' };
const server = createServer((req, res) => {
  registry.requests.push(`${req.method} ${req.url}`);
  res.statusCode = 404;
  res.end('{}');
});
server.on('connection', () => { registry.connections++; });

before(async () => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  registry.url = `http://127.0.0.1:${address.port}/`;
});

/** @type {string[]} */
const links = [];

after(() => {
  for (const dir of links.splice(0)) rmSync(dir, { recursive: true, force: true });
  server.closeAllConnections();
  server.close();
  cleanup();
});

/** @type {Promise<string | false> | undefined} */
let below10;

/** @returns {Promise<string | false>} why a test that needs pnpm 10 or later skips */
function needsPnpm10() {
  below10 ??= (async () => {
    const missing = missingAny('pnpm', 'uv');
    if (missing) return missing;
    const res = await realRun(['pnpm', '--version'], { cwd: process.cwd(), timeoutMs: 60_000, extraEnv: { COREPACK_ENABLE_NETWORK: '0' } });
    const major = Number(/^(\d+)\./.exec(res.stdout.trim())?.[1]);
    return res.code === 0 && major >= 10 ? false : `this test needs pnpm 10 or later (pnpm --version gave ${JSON.stringify(res.stdout.trim() || res.stderr.trim())})`;
  })();
  return below10;
}

/**
 * @param {{ root: string, git: (args: string[]) => string }} repo
 * @returns {string} the state of the tree that git sees, with the bytes of pnpm-lock.yaml
 */
function treeState(repo) {
  const lock = join(repo.root, 'pnpm-lock.yaml');
  return `${repo.git(['status', '--porcelain', '--ignored', '--untracked-files=all'])}\n${existsSync(lock) ? readFileSync(lock, 'utf8') : '(no pnpm-lock.yaml)'}`;
}

/**
 * @param {(m: any) => void} [edit]
 */
function registryRepo(edit) {
  const repo = archRepo((m) => {
    m.files['.npmrc'] = `registry=${registry.url}\n`;
    if (edit) edit(m);
  });
  repo.commit('tree');
  return repo;
}

test('(i) a tree that names another pnpm version: no connection, nothing written; the pnpm at hand lists or it is S2-TOOL', async (t) => {
  const why = await needsPnpm10();
  if (why) {
    t.skip(why);
    return;
  }
  for (const pkg of [
    { name: 'fixture-root', private: true, packageManager: 'pnpm@9.0.0' },
    { name: 'fixture-root', private: true, devEngines: { packageManager: { name: 'pnpm', version: '9.0.0', onFail: 'download' } } },
  ]) {
    const repo = registryRepo((m) => { m.files['package.json'] = `${JSON.stringify(pkg)}\n`; });
    const state = treeState(repo);
    const connections = registry.connections;
    let result;
    try {
      result = (await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings;
    } catch (err) {
      assert.ok(err instanceof ToolError, String(err));
      assert.equal(err.code, 'S2-TOOL');
      result = err.code;
    }
    assert.ok(result === 'S2-TOOL' || (Array.isArray(result) && result.length === 0), JSON.stringify(result));
    assert.equal(registry.connections, connections, `pnpm opened a connection: ${registry.requests.join(' ')}`);
    assert.equal(treeState(repo), state, 'the listing wrote into the tree');
  }
});

const CONFIG_DEP_FIX = 'the listing runs pnpm offline with an empty store, and this pnpm version cannot list a workspace with config dependencies that way: use a pnpm version that can, or declare the members with a workspace of kind directories';

test('a workspace file that declares a config dependency: a listing or S2-TOOL, no connection, nothing written', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = registryRepo((m) => {
    m.files['pnpm-workspace.yaml'] = 'packages:\n  - packages/*\nconfigDependencies:\n  cfg-dep: "1.0.0+sha512-AAAA"\n';
  });
  const state = treeState(repo);
  const connections = registry.connections;
  let result;
  try {
    result = (await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings;
  } catch (err) {
    assert.ok(err instanceof ToolError, String(err));
    assert.equal(err.code, 'S2-TOOL');
    if (/CONFIG_DEP/.test(err.message)) assert.equal(err.instead, CONFIG_DEP_FIX);
    result = err.code;
  }
  assert.ok(result === 'S2-TOOL' || (Array.isArray(result) && result.length === 0), JSON.stringify(result));
  assert.equal(registry.connections, connections, `pnpm opened a connection: ${registry.requests.join(' ')}`);
  assert.equal(treeState(repo), state, 'the listing wrote into the tree');
});

test('a workspace file whose comment holds the word configDependencies lists normally', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = registryRepo((m) => {
    m.files['pnpm-workspace.yaml'] = '# configDependencies: none in this workspace\npackages:\n  - packages/*\n';
  });
  const state = treeState(repo);
  const connections = registry.connections;
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }))).findings, []);
  assert.equal(registry.connections, connections);
  assert.equal(treeState(repo), state);
});

test('a pnpm that fails on a config dependency gets the fix text that says why', { skip: missingAny('uv') }, async () => {
  const repo = archRepo();
  const failed = { code: 1, signal: null, stdout: '', stderr: 'Error: ERR_PNPM_BAD_CONFIG_DEP\n  Failed to resolve config dependency cfg-dep@1.0.0\n' };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', failed, []) })), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-TOOL');
    assert.match(e.message, /^cannot list the pnpm workspace in \.: pnpm ls -r --depth -1 --json exited 1$/);
    assert.equal(e.instead, CONFIG_DEP_FIX);
    return true;
  });
  const told = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', failed, []) });
  await assert.rejects(units.check(told), (e) => e instanceof ToolError && e.code === 'S2-TOOL');
  assert.deepEqual(told.notices, ['pnpm ls -r --depth -1 --json: Error: ERR_PNPM_BAD_CONFIG_DEP', 'pnpm ls -r --depth -1 --json:   Failed to resolve config dependency cfg-dep@1.0.0']);
});

/**
 * @param {string} dir
 * @param {() => Promise<void>} fn
 */
async function withTmpdir(dir, fn) {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}

test('a temporary directory inside the tree, or a link into it, is S2-TOOL before anything is made', { skip: missingAny('uv') }, async () => {
  const repo = archRepo((m) => { m.files['.gitignore'] += 'scratch/\n'; });
  mkdirSync(join(repo.root, 'scratch'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'square2-tmp-link-'));
  links.push(outside);
  symlinkSync(join(repo.root, 'scratch'), join(outside, 'link'));
  for (const temp of [join(repo.root, 'scratch'), join(outside, 'link')]) {
    /** @type {import('../support/repo-fixture.mjs').Call[]} */
    const calls = [];
    const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: toolRun(calls) });
    await withTmpdir(temp, async () => {
      await assert.rejects(units.check(ctx), (e) => {
        assert.ok(e instanceof ToolError);
        assert.equal(e.code, 'S2-TOOL');
        assert.equal(e.message, 'the temporary directory of the system lies inside the repository, so the empty store of pnpm would be made in the checked tree');
        assert.ok(!e.message.includes('/') && !e.instead.includes(repo.root), e.message);
        return true;
      });
    });
    assert.deepEqual(readdirSync(join(repo.root, 'scratch')), [], temp);
    assert.deepEqual(calls.filter((c) => c.argv[0] === 'pnpm'), [], temp);
  }
});

test('the empty store of pnpm is removed after a listing, a failing pnpm and a pnpm that cannot start', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo();
  /** @type {Array<Error | import('../../src/base/process.mjs').RunResult | null>} */
  const outcomes = [null, { code: 1, signal: null, stdout: '', stderr: 'broken\n' }, { code: null, signal: 'SIGTERM', stdout: '', stderr: '' }, spawnError('EACCES')];
  for (const outcome of outcomes) {
    /** @type {import('../support/repo-fixture.mjs').Call[]} */
    const calls = [];
    const run = outcome === null ? toolRun(calls) : failingRun('pnpm', outcome, calls);
    const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run });
    if (outcome === null) assert.deepEqual((await units.check(ctx)).findings, []);
    else await assert.rejects(units.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-TOOL');
    const arg = calls.find((c) => c.argv[0] === 'pnpm')?.argv.find((a) => a.startsWith('--config.store-dir='));
    assert.ok(arg, JSON.stringify(calls));
    assert.ok(!existsSync(arg.slice('--config.store-dir='.length)), `the store stays after ${JSON.stringify(outcome)}`);
  }
});
