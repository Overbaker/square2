import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { shown, check as units } from '../../src/checks/builtin/units.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny } from '../support/repo-fixture.mjs';

after(cleanup);

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const GUARDRAILS = [{ id: 'ARCH-EXPORTS' }, { id: 'ARCH-TSCONFIG' }, { id: 'ARCH-UNIT' }];

/** @param {any} arch @param {string} id */
const unitOf = (arch, id) => arch.units.find((/** @type {any} */ u) => u.id === id);

/**
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 */
function printable(findings) {
  for (const f of findings) {
    for (const text of [f.subject, f.message, f.instead]) assert.doesNotMatch(String(text), CONTROL, JSON.stringify(text));
  }
}

/**
 * A tsc listing that names the solution and the given references.
 * @param {string[]} references
 */
function tscListing(references) {
  return { code: 0, signal: null, stdout: `Projects in this build: \n${references.map((r) => `    * ${r}\n`).join('')}    * tsconfig.json\n`, stderr: '' };
}

test('shown: a name with a control character, a quote or a backslash is JSON with \\uXXXX for what JSON leaves; other names stay', () => {
  assert.equal(shown('./plain/name-1.json'), './plain/name-1.json');
  assert.equal(shown('./a\tb'), '"./a\\tb"');
  assert.equal(shown('"./a\\tb"'), '"\\"./a\\\\tb\\""');
  assert.equal(shown('./a\u2028b'), '"./a\\u2028b"');
  assert.equal(shown('./a\u2029b'), '"./a\\u2029b"');
  assert.equal(shown('./a\u009bb'), '"./a\\u009bb"');
  assert.equal(shown('./a\u007fb'), '"./a\\u007fb"');
  assert.equal(shown('a"b'), '"a\\"b"');
  for (const text of ['./a\tb', '"./a\\tb"', './a\u2028b', './a\u2029b', './a\u009bb', 'x\u0000']) assert.doesNotMatch(shown(text), CONTROL);
});

test('each pair of names gives two fingerprints after finalizeFindings, and no text holds a control character', async () => {
  const pairs = [['./a\u2028b', './a\u2029b'], ['./a\u009bb', './a\u001bb'], ['./a\u009bb', './ab']];
  for (const [one, two] of pairs) {
    const repo = archRepo((m) => {
      m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', [/** @type {string} */ (one)]: './x.js', [/** @type {string} */ (two)]: './y.js' } })}\n`;
    });
    const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
    assert.equal(findings.length, 2, JSON.stringify(findings));
    printable(findings);
    const final = finalizeFindings(findings, GUARDRAILS);
    assert.equal(new Set(final.map((f) => f.fingerprint)).size, 2, JSON.stringify([one, two]));
  }
  const repo = archRepo();
  const listing = tscListing(['pkg/a\tb.json', '"pkg/a\\tb.json"', 'packages/pkg-a/tsconfig.json']);
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', listing, []) }));
  assert.deepEqual(findings.map((f) => f.subject).sort(), [
    'reference "\\"pkg/a\\\\tb.json\\"" of workspace tsc is no project tsconfig.json',
    'reference "pkg/a\\tb.json" of workspace tsc is no project tsconfig.json',
  ]);
  printable(findings);
  assert.equal(new Set(finalizeFindings(findings, GUARDRAILS).map((f) => f.fingerprint)).size, 2);
});

test('a quoted name gets no second pair of quotes in the fix text', async () => {
  const repo = archRepo((m) => {
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './a\tb': './x.js', './plain': './p.js' } })}\n`;
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
  assert.deepEqual(findings.map((f) => f.instead).sort(), [
    'add "./a\\tb" to the entrypoints of unit unit-pkg-a in .square2/architecture.json, or remove the export',
    'add "./plain" to the entrypoints of unit unit-pkg-a in .square2/architecture.json, or remove the export',
  ]);
});

test('a solution file whose name starts with - is given to tsc as ./<path> and its projects are listed', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo((m) => {
    m.files['-sol.json'] = '{ "files": [], "references": [{ "path": "packages/pkg-a" }] }\n';
    m.architecture.workspaces.find((/** @type {any} */ w) => w.id === 'tsc').file = '-sol.json';
  });
  /** @type {import('../support/repo-fixture.mjs').Call[]} */
  const calls = [];
  const ctx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('none', new Error('unused'), calls) });
  assert.deepEqual((await units.check(ctx)).findings, []);
  const tsc = calls.filter((c) => c.argv.includes('-b'));
  assert.equal(tsc.at(-1)?.argv.at(-1), './-sol.json');
});

test('a reference to the tsconfig.json at the root is no project of a unit directory, and . is no member', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo((m) => {
    m.files['tsconfig.json'] = '{ "compilerOptions": { "composite": true }, "files": [], "references": [{ "path": "packages/pkg-a" }] }\n';
    m.files['tsconfig.other.json'] = '{ "files": [], "references": [{ "path": "./tsconfig.json" }] }\n';
    const arch = m.architecture;
    arch.workspaces.push({ id: 'tsc-other', kind: 'tsconfig', file: 'tsconfig.other.json', why: 'a second solution', decided_by: arch.workspaces[0].decided_by });
    unitOf(arch, 'unit-pkg-a').member_of.push('tsc-other');
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'] }));
  assert.deepEqual(findings, [{
    guardrail: 'ARCH-TSCONFIG',
    path: 'tsconfig.other.json',
    subject: 'reference tsconfig.json of workspace tsc-other is no project tsconfig.json',
    message: 'references tsconfig.json at the root of the repository, which is no project tsconfig.json of a unit directory',
    instead: 'reference the unit directory (its tsconfig.json)',
  }]);
  assert.ok(findings.every((f) => f.path !== '.' && !String(f.instead).includes('aggregator')));
});

test('a member directory with a control character is S2-TOOL for a directories workspace and for a tsc project', { skip: missingAny('pnpm', 'uv') }, async () => {
  const dirs = archRepo();
  mkdirSync(join(dirs.root, 'tools', 'bad\nname'));
  writeFileSync(join(dirs.root, 'tools', 'bad\nname', 'x.mjs'), 'export {};\n');
  dirs.git(['add', '-A']);
  await assert.rejects(units.check(await checkContext(dirs, { ids: ['ARCH-UNIT'] })), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-TOOL');
    assert.match(e.message, /tools\/bad\\nname/);
    assert.equal(e.instead, 'rename the member directory, or fix the workspace');
    return true;
  });
  const tsc = archRepo();
  mkdirSync(join(tsc.root, 'packages', 'a\tb'));
  writeFileSync(join(tsc.root, 'packages', 'a\tb', 'tsconfig.json'), '{}\n');
  tsc.git(['add', '-A']);
  const listing = tscListing(['packages/a\tb/tsconfig.json', 'packages/pkg-a/tsconfig.json']);
  await assert.rejects(units.check(await checkContext(tsc, { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', listing, []) })), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-TOOL');
    assert.match(e.message, /packages\/a\\tb\/tsconfig\.json/);
    assert.equal(e.instead, 'rename the member directory, or fix the workspace');
    return true;
  });
});

test('ctx.resolveBin: only S2-ENGINE-MISSING tries the next place; another error leaves the check; an empty list is S2-TOOL', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo();
  /** @type {import('../support/repo-fixture.mjs').Call[]} */
  const calls = [];
  const missingCtx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('none', new Error('unused'), calls) });
  missingCtx.resolveBin = () => { throw new ToolError('S2-ENGINE-MISSING', 'typescript is not installed', 'install it'); };
  assert.deepEqual((await units.check(missingCtx)).findings, []);
  assert.ok(calls.some((c) => c.argv[0]?.endsWith('tsc')), 'the next place was tried');
  const other = new ToolError('S2-ENGINE-FAILED', 'the resolver broke', 'fix it');
  const otherCtx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'] });
  otherCtx.resolveBin = () => { throw other; };
  await assert.rejects(units.check(otherCtx), (e) => e === other);
  const typeCtx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'] });
  const bug = new TypeError('not a function');
  typeCtx.resolveBin = () => { throw bug; };
  await assert.rejects(units.check(typeCtx), (e) => e === bug);
  const emptyCtx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'] });
  emptyCtx.resolveBin = () => [];
  await assert.rejects(units.check(emptyCtx), (e) => e instanceof ToolError && e.code === 'S2-TOOL' && e.instead !== '');
});

test('when tsc cannot list a solution, the one finding is that it cannot be listed', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo((m) => { m.files['tsconfig.json'] = '{ "files": [], "references": [{ "path": "packages/pkg-a/nonexistent.json" }] }\n'; });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'] }));
  assert.deepEqual(findings.map((f) => [f.guardrail, f.path, f.subject]), [['ARCH-TSCONFIG', 'tsconfig.json', 'solution graph of workspace tsc cannot be listed']]);
});
