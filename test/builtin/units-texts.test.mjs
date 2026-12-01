import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { check as units } from '../../src/checks/builtin/units.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny, unit } from '../support/repo-fixture.mjs';

after(cleanup);

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * @param {string} code
 * @param {RegExp} message
 * @returns {(e: unknown) => boolean}
 */
function toolError(code, message) {
  return (e) => {
    assert.ok(e instanceof ToolError, String(e));
    assert.equal(e.code, code);
    assert.notEqual(e.instead, '');
    assert.match(e.message, message);
    return true;
  };
}

/** @param {any} arch @param {string} id */
const unitOf = (arch, id) => arch.units.find((/** @type {any} */ u) => u.id === id);

test('a pnpm member whose directory name holds a line break is S2-TOOL', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo();
  mkdirSync(join(repo.root, 'packages', 'bad\nname'));
  writeFileSync(join(repo.root, 'packages', 'bad\nname', 'package.json'), '{"name":"bad"}\n');
  repo.git(['add', '-A']);
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'] });
  assert.ok((await ctx.files()).includes('packages/bad\nname/package.json'), 'git lists the member');
  await assert.rejects(units.check(ctx), toolError('S2-TOOL', /^pnpm reported .*bad\\nname.*which is no member directory/));
});

test('a uv member path with a control character is S2-TOOL', { skip: missingAny('pnpm') }, async () => {
  const repo = archRepo();
  const root = realpathSync(repo.root);
  const out = { code: 0, signal: null, stdout: `${root}/pylibs/a\tb\n${root}/pylibs/lib-b\n`, stderr: '' };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('uv', out, []) })), toolError('S2-TOOL', /^uv reported "[^"]*pylibs\/a\\tb"/));
});

test('a member whose package.json git does not list is S2-TOOL with its own message', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => {
    m.files['.gitignore'] += 'packages/ignored-pkg/\n';
    m.files['packages/ignored-pkg/package.json'] = '{"name":"ignored-pkg"}\n';
  });
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] })), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-TOOL');
    assert.equal(e.message, 'pnpm reported the member packages/ignored-pkg of the workspace in ., whose package.json git does not list');
    assert.equal(e.instead, 'track packages/ignored-pkg/package.json, or remove the directory from the workspace');
    assert.doesNotMatch(e.message, /line break/);
    return true;
  });
});

test('only .. and the paths below it are outside the repository: a directory named ..foo is inside', { skip: missingAny('pnpm') }, async () => {
  const repo = archRepo((m) => { m.files['..foo/pyproject.toml'] = '[project]\nname = "dots"\nversion = "0"\n'; });
  const root = realpathSync(repo.root);
  const listing = { code: 0, signal: null, stdout: `${root}\n${root}/..foo\n${root}/pylibs/lib-b\n`, stderr: '' };
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('uv', listing, []) }));
  assert.deepEqual(findings.map((f) => [f.path, f.subject]), [['..foo', 'member of workspace uv without a unit']]);
  const outside = { code: 0, signal: null, stdout: `${root}/../elsewhere\n`, stderr: '' };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('uv', outside, []) })), toolError('S2-TOOL', /elsewhere.*which is no member directory/));
});

test('an export key with a control character is written as JSON; other keys stay as they are', async () => {
  const repo = archRepo((m) => {
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './a\u0007b': './x.js', './plain': './p.js' } })}\n`;
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
  assert.deepEqual(findings.map((f) => f.subject).sort(), [
    'export "./a\\u0007b" is not an entrypoint of unit unit-pkg-a',
    'export ./plain is not an entrypoint of unit unit-pkg-a',
  ]);
  for (const f of findings) {
    assert.doesNotMatch(f.subject, CONTROL);
    assert.doesNotMatch(/** @type {string} */ (f.message), CONTROL);
    assert.equal(typeof fingerprint(f.guardrail, f.path, f.subject), 'string');
  }
  assert.ok(findings.some((f) => f.message === 'exports "./a\\u0007b", which is not an entrypoint of unit unit-pkg-a'));
});

test('a reference with a control character that tsc prints is written as JSON', async () => {
  const repo = archRepo();
  const listing = { code: 0, signal: null, stdout: 'Projects in this build: \n    * packages/x\u0001y/tsconfig.json\n    * packages/pkg-a/tsconfig.json\n    * tsconfig.json\n', stderr: '' };
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', listing, []) }));
  assert.deepEqual(findings.map((f) => [f.path, f.subject, f.message]), [[
    'tsconfig.json',
    'reference "packages/x\\u0001y/tsconfig.json" of workspace tsc is no project tsconfig.json',
    'references "packages/x\\u0001y/tsconfig.json", which is not a listed project tsconfig.json',
  ]]);
});

test('two solutions of one file give two findings with two fingerprints', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo((m) => {
    m.files['tsconfig.json'] = '{ "files": [], "references": [{ "path": "packages/pkg-a" }, { "path": "packages/pkg-a/package.json" }] }\n';
    m.architecture.workspaces.push({ id: 'tsc-again', kind: 'tsconfig', file: 'tsconfig.json', why: 'the same solution again', decided_by: m.architecture.workspaces[0].decided_by });
    unitOf(m.architecture, 'unit-pkg-a').member_of.push('tsc-again');
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'] }));
  assert.deepEqual(findings.map((f) => f.subject).sort(), [
    'reference packages/pkg-a/package.json of workspace tsc is no project tsconfig.json',
    'reference packages/pkg-a/package.json of workspace tsc-again is no project tsconfig.json',
  ]);
  assert.equal(new Set(findings.map((f) => fingerprint(f.guardrail, f.path, f.subject))).size, 2);
});

test('a package.json that cannot be read is S2-TOOL; one whose top value is no object is a finding', async () => {
  const repo = archRepo();
  const target = join(realpathSync(repo.root), 'packages/pkg-a/package.json');
  const original = fs.readFileSync;
  fs.readFileSync = /** @type {any} */ ((/** @type {any} */ path, /** @type {any} */ ...rest) => {
    if (String(path) === target) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return /** @type {any} */ (original)(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] })), toolError('S2-TOOL', /^cannot read packages\/pkg-a\/package\.json \(EACCES\)$/));
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  for (const text of ['[]', '"hello"', 'null', '3']) {
    repo.put('packages/pkg-a/package.json', `${text}\n`);
    const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
    assert.deepEqual(findings, [{ guardrail: 'ARCH-EXPORTS', path: 'packages/pkg-a/package.json', subject: 'package.json of unit unit-pkg-a is no JSON object', message: 'is no JSON object', instead: 'make the package.json one JSON object' }], text);
  }
  repo.put('packages/pkg-a/package.json', '{\n');
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }))).findings.map((f) => f.subject), ['package.json of unit unit-pkg-a is not valid JSON']);
});

test('the short forms of exports: a text and an object of conditions export .', async () => {
  for (const exportsField of ['./dist/index.js', { import: './dist/index.js', require: './dist/index.cjs' }]) {
    const repo = archRepo((m) => { m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: exportsField })}\n`; });
    assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }))).findings, [], JSON.stringify(exportsField));
    repo.editArch((a) => { delete unitOf(a, 'unit-pkg-a').entrypoints; });
    assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }))).findings.map((f) => f.subject), ['export . is not an entrypoint of unit unit-pkg-a'], JSON.stringify(exportsField));
  }
});

test('a package.json that is a symbolic link is not read, even when the file list names it', async () => {
  const repo = archRepo((m) => { m.files['elsewhere/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './x.js', './evil': './y.js' } })}\n`; });
  fs.rmSync(join(repo.root, 'packages/pkg-a/package.json'));
  symlinkSync('../../elsewhere/package.json', join(repo.root, 'packages/pkg-a/package.json'));
  const ctx = await checkContext(repo, { ids: ['ARCH-EXPORTS'] });
  const listed = await ctx.files();
  ctx.files = async () => [...new Set([...listed, 'packages/pkg-a/package.json'])].sort();
  const { findings } = await units.check(ctx);
  assert.deepEqual(findings.map((f) => [f.path, f.subject]), [['packages/pkg-a', 'unit unit-pkg-a declares entrypoints without a package.json']]);
});

test('a unit that holds no file is an ARCH-UNIT finding only when ARCH-UNIT is given', { skip: missingAny('pnpm', 'uv', 'tsc') }, async () => {
  const repo = archRepo((m) => { m.architecture.units.push(unit('unit-ghost', 'ghost')); });
  const subjects = async (/** @type {string[]} */ ids) => (await units.check(await checkContext(repo, { ids }))).findings.map((f) => `${f.guardrail} ${f.subject}`);
  assert.deepEqual(await subjects(['ARCH-UNIT']), ['ARCH-UNIT unit unit-ghost holds no file']);
  assert.deepEqual(await subjects(['ARCH-TSCONFIG']), []);
  assert.deepEqual(await subjects(['ARCH-EXPORTS']), []);
  assert.deepEqual(await subjects(['ARCH-TSCONFIG', 'ARCH-EXPORTS']), []);
});

test('a workspace at the root of the repository with root unit: the finding at . says to declare the root as aggregator', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.architecture.workspaces.find((/** @type {any} */ w) => w.id === 'uv').root = 'unit'; });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(findings, [{
    guardrail: 'ARCH-UNIT',
    path: '.',
    subject: 'member of workspace uv without a unit',
    message: 'is a member of uv . without a unit',
    instead: 'declare root of workspace uv as aggregator in .square2/architecture.json: a unit cannot be at the root of the repository',
  }]);
});

/**
 * A second pnpm workspace in the directory web, whose root is a unit.
 * @param {boolean} declared whether web is a declared unit
 */
function pnpmInSubdirectory(declared) {
  return archRepo((m) => {
    m.files['web/package.json'] = '{"name":"web","private":true}\n';
    m.files['web/pnpm-workspace.yaml'] = 'packages:\n  - apps/*\n';
    m.files['web/apps/app/package.json'] = '{"name":"web-app"}\n';
    const arch = m.architecture;
    arch.workspaces.push({ id: 'pnpm-web', kind: 'pnpm', dir: 'web', root: 'unit', why: 'the web workspace', decided_by: arch.workspaces[0].decided_by });
    arch.units.push(unit('unit-web-app', 'web/apps/app', { member_of: ['pnpm-web'] }));
    if (declared) arch.units.push(unit('unit-web', 'web', { member_of: ['pnpm-web'] }));
  });
}

test('a pnpm workspace in a sub directory with root unit needs a unit at its directory', { skip: missingAny('pnpm', 'uv') }, async () => {
  const without = await units.check(await checkContext(pnpmInSubdirectory(false), { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(without.findings, [{
    guardrail: 'ARCH-UNIT',
    path: 'web',
    subject: 'member of workspace pnpm-web without a unit',
    message: 'is a member of pnpm web without a unit',
    instead: 'add a unit entry to .square2/architecture.json',
  }]);
  assert.deepEqual((await units.check(await checkContext(pnpmInSubdirectory(true), { ids: ['ARCH-UNIT'] }))).findings, []);
});
