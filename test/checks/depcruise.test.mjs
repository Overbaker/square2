import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { resolveNodeBin } from '../../src/checks/engine-util.mjs';
import { check, depcruiseRuleName, isRelativeSpecifier, mapDepcruiseOutput, matchesSpecifier } from '../../src/checks/engines/depcruise.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const SPECIFIER = fileURLToPath(new URL('../fixtures/checks/specifier', import.meta.url));
const TREES = ['alias', 'plain', 'relative'];
const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_DEPCRUISE = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'dependency-cruiser', 'package.json'));

/** The forbidden rule of the fixture configuration. */
const NO_DB = { name: 'no-db', severity: 'error', from: { path: '^src/' }, to: { path: 'lib/db$' } };

/** @param {Record<string, unknown>} [options] */
const noDb = (options = {}) => guardrail('S2-DEP-NO-DB', 'depcruise', options, { scope: ['src/**'] });

/** @param {string} tree @returns {string} */
const recorded = (tree) => readFileSync(join(SPECIFIER, 'recorded', `${tree}.json`), 'utf8');

test('depcruise: maps rule names, relativizes paths and applies scope and exclude', () => {
  const g = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['apps/**'], exclude: ['**/test/**'] });
  assert.equal(depcruiseRuleName(g), 'no-vendor');
  assert.equal(depcruiseRuleName(guardrail('S2-DEP-NO-VENDOR', 'depcruise', { rule: 'custom-name' })), 'custom-name');
  const out = JSON.stringify({ summary: { violations: [
    { from: 'apps/a/src/x.ts', to: 'pg', rule: { name: 'no-vendor' } },
    { from: 'apps/a/test/x.ts', to: 'pg', rule: { name: 'no-vendor' } },
    { from: 'apps/a/src/y.ts', to: 'ws', rule: { name: 'other-rule' } },
    { from: 'libs/z.ts', to: 'pg', rule: { name: 'no-vendor' } },
  ] } });
  assert.deepEqual(mapDepcruiseOutput('/r', out, [g], []), [{ guardrail: 'S2-DEP-NO-VENDOR', path: 'apps/a/src/x.ts', subject: 'pg', message: 'imports pg' }]);
  assert.throws(() => mapDepcruiseOutput('/r', 'not json', [g], []), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
});

test('depcruise: the subject is unresolvedTo, never the resolved file', () => {
  const g = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['apps/**'] });
  const out = JSON.stringify({ summary: { violations: [{ from: 'apps/a.ts', to: 'node_modules/.pnpm/pg@8.11.0/node_modules/pg/lib/index.js', unresolvedTo: 'pg', rule: { name: 'no-vendor' } }] } });
  assert.deepEqual(mapDepcruiseOutput('/r', out, [g], []).map((f) => f.subject), ['pg']);
});

test('depcruise: relative specifiers', () => {
  for (const s of ['.', '..', './x', '../x', '../../lib/db']) assert.equal(isRelativeSpecifier(s), true, s);
  for (const s of ['@lib/db', 'lib/db', '.x', '..x', 'pg']) assert.equal(isRelativeSpecifier(s), false, s);
});

for (const tree of TREES) {
  const expected = { alias: [0, 1], plain: [1, 1], relative: [0, 0] }[tree] ?? [];
  test(`depcruise specifier option, recorded output of the ${tree} tree: ${expected[0]} finding without it, ${expected[1]} with it`, () => {
    const without = mapDepcruiseOutput(join(SPECIFIER, 'trees', tree), recorded(tree), [noDb()], [], [NO_DB]);
    const withOption = mapDepcruiseOutput(join(SPECIFIER, 'trees', tree), recorded(tree), [noDb({ match_specifier: true })], [], [NO_DB]);
    assert.equal(without.length, expected[0]);
    assert.equal(withOption.length, expected[1]);
    for (const f of [...without, ...withOption]) assert.deepEqual(f, { guardrail: 'S2-DEP-NO-DB', path: 'src/a.ts', subject: '@lib/db', message: 'imports @lib/db' });
  });
}

test('depcruise specifier option: only for guardrails that set it, only with a rule of that name, and only in scope', () => {
  const alias = recorded('alias');
  const root = join(SPECIFIER, 'trees', 'alias');
  assert.deepEqual(mapDepcruiseOutput(root, alias, [noDb({ match_specifier: 'yes' })], [], [NO_DB]), []);
  assert.deepEqual(mapDepcruiseOutput(root, alias, [noDb({ match_specifier: true })], [], []), []);
  assert.deepEqual(mapDepcruiseOutput(root, alias, [guardrail('S2-DEP-NO-DB', 'depcruise', { match_specifier: true }, { scope: ['lib/**'] })], [], [NO_DB]), []);
  assert.deepEqual(mapDepcruiseOutput(root, alias, [noDb({ match_specifier: true })], ['src/a.ts'], [NO_DB]), []);
  const other = guardrail('S2-DEP-OTHER', 'depcruise', { match_specifier: true }, { scope: ['src/**'] });
  assert.deepEqual(mapDepcruiseOutput(root, alias, [other], [], [NO_DB, { name: 'other', to: { path: 'nothing-matches' } }]), []);
});

test('depcruise specifier match: to.pathNot excludes by the specifier and by the resolved path', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['aliased', 'local', 'import'] };
  assert.equal(matchesSpecifier(NO_DB, 'src/a.ts', dep), true);
  assert.equal(matchesSpecifier({ ...NO_DB, to: { path: 'lib/db$', pathNot: '^@lib/' } }, 'src/a.ts', dep), false);
  assert.equal(matchesSpecifier({ ...NO_DB, to: { path: 'lib/db$', pathNot: '\\.ts$' } }, 'src/a.ts', dep), false);
  assert.equal(matchesSpecifier({ ...NO_DB, to: { path: 'lib/db$', pathNot: 'nothing' } }, 'src/a.ts', dep), true);
  assert.equal(matchesSpecifier({ ...NO_DB, to: { path: 'lib/db$', pathNot: ['nothing', '\\.ts$'] } }, 'src/a.ts', { ...dep, resolved: 'lib\\db.ts' }), false);
});

test('depcruise specifier match: from, groups, lists and dependency types', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['aliased', 'local', 'import'] };
  assert.equal(matchesSpecifier(NO_DB, 'test/a.ts', dep), false);
  assert.equal(matchesSpecifier({ ...NO_DB, from: { path: '^src/', pathNot: 'a\\.ts$' } }, 'src/a.ts', dep), false);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'lib/db$' } }, 'anything.ts', dep), true);
  assert.equal(matchesSpecifier({ name: 'x', from: { path: '^src/([^/]+)/' }, to: { path: '^@$1/' } }, 'src/lib/a.ts', dep), true);
  assert.equal(matchesSpecifier({ name: 'x', from: { path: '^src/([^/]+)/' }, to: { path: '^@$1/' } }, 'src/app/a.ts', dep), false);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: ['^pg$', 'lib/db$'] } }, 'a.ts', dep), true);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'lib/db$', dependencyTypes: ['aliased'] } }, 'a.ts', dep), true);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'lib/db$', dependencyTypes: ['local'] } }, 'a.ts', dep), false, 'local is not counted');
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'lib/db$', dependencyTypesNot: ['aliased'] } }, 'a.ts', dep), false);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'db' } }, 'a.ts', { module: './db', resolved: 'db.ts' }), false, 'a relative specifier is never matched by its text');
  assert.equal(matchesSpecifier({ name: 'x', to: {} }, 'a.ts', dep), false);
});

test('depcruise engine: the configuration is read by a program started through ctx.run; the cruise runs in the checked tree', async () => {
  const tree = join(SPECIFIER, 'trees', 'alias');
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (argv, opts) => {
    if (argv[0] === 'fake-depcruise') return argv.includes('--version') ? { code: 0, signal: null, stdout: '1.0.0\n', stderr: '' } : { code: 0, signal: null, stdout: recorded('alias'), stderr: '' };
    return run(argv, opts);
  };
  const rec = recordingRun(inner);
  const ctx = engineContext({ root: tree, repoRoot: SPECIFIER, guardrails: [noDb({ match_specifier: true })], run: rec.run });
  const res = await check.check(ctx);
  assert.deepEqual(res, { findings: [{ guardrail: 'S2-DEP-NO-DB', path: 'src/a.ts', subject: '@lib/db', message: 'imports @lib/db' }], version: '1.0.0', unknown: [] });
  const reader = rec.calls.find((c) => c.argv[0] === process.execPath);
  assert.ok(reader && reader.argv.includes(join(SPECIFIER, '.dependency-cruiser.cjs')) && reader.opts.cwd === SPECIFIER);
  const cruise = rec.calls.find((c) => c.argv.includes('--output-type'));
  assert.ok(cruise && cruise.opts.cwd === tree);
  assert.deepEqual(cruise.argv.slice(cruise.argv.indexOf('--') + 1), ['src']);
  const plain = await check.check(engineContext({ root: tree, repoRoot: SPECIFIER, guardrails: [noDb()], run: inner }));
  assert.deepEqual(plain.findings, []);
});

test('depcruise engine: a configuration that does not load is S2-ENGINE-FAILED', async () => {
  const dir = writeTree(engineTemp(), { '.dependency-cruiser.cjs': "throw new Error('broken config');\n", 'src/a.ts': 'export {};\n' });
  const ctx = engineContext({ root: dir, guardrails: [noDb()] });
  await assert.rejects(check.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /^cannot load \.dependency-cruiser\.cjs: loading it threw an error$/.test(e.message));
  assert.deepEqual(ctx.notices, ['the dependency-cruiser configuration reader: .dependency-cruiser.cjs: broken config']);
});

test('depcruise engine: no configuration is S2-ENGINE-MISSING', async () => {
  const dir = writeTree(engineTemp(), { 'src/a.ts': 'export {};\n' });
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [noDb()] })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && /no dependency-cruiser config/.test(e.message));
});

test('depcruise real tool on the three specifier trees', { skip: !HAVE_DEPCRUISE && 'set SQUARE2_TOOLS_REPO to a repository with the real tools installed' }, async () => {
  const resolveBin = (/** @type {string} */ name, /** @type {string} */ pkg) => resolveNodeBin(TOOLS, name, pkg);
  /** @type {Record<string, [number, number]>} */
  const expected = { alias: [0, 1], plain: [1, 1], relative: [0, 0] };
  for (const tree of TREES) {
    const root = join(SPECIFIER, 'trees', tree);
    for (const [i, options] of [{}, { match_specifier: true }].entries()) {
      const res = await check.check(engineContext({ root, repoRoot: SPECIFIER, guardrails: [noDb(options)], run, resolveBin }));
      assert.equal(res.findings.length, expected[tree][i], `${tree} ${JSON.stringify(options)}`);
      for (const f of res.findings) assert.deepEqual(f, { guardrail: 'S2-DEP-NO-DB', path: 'src/a.ts', subject: '@lib/db', message: 'imports @lib/db' });
    }
  }
});

test('depcruise specifier option, recorded output of the twice tree (an import and a require of one specifier): one finding', () => {
  const twice = recorded('twice');
  const deps = JSON.parse(twice).modules.find((/** @type {any} */ m) => m.source === 'src/a.ts').dependencies;
  assert.deepEqual(deps.map((/** @type {any} */ d) => d.module), ['@lib/db', '@lib/db']);
  const root = join(SPECIFIER, 'trees', 'twice');
  assert.deepEqual(mapDepcruiseOutput(root, twice, [noDb()], [], [NO_DB]), []);
  assert.deepEqual(mapDepcruiseOutput(root, twice, [noDb({ match_specifier: true })], [], [NO_DB]), [{ guardrail: 'S2-DEP-NO-DB', path: 'src/a.ts', subject: '@lib/db', message: 'imports @lib/db' }]);
  const both = JSON.parse(twice);
  both.summary.violations.push({ from: 'src/a.ts', to: 'lib/db.ts', unresolvedTo: '@lib/db', rule: { name: 'no-db', severity: 'error' } });
  assert.equal(mapDepcruiseOutput(root, JSON.stringify(both), [noDb({ match_specifier: true })], [], [NO_DB]).length, 1, 'a finding of the tool itself counts too');
});

test('depcruise engine: a guardrail that sets match_specifier needs a forbidden rule of its name in the configuration', async () => {
  const root = join(SPECIFIER, 'trees', 'alias');
  /** @type {import('../../src/base/process.mjs').Run} */
  const cruise = async (argv, opts) => (argv[0] === 'fake-depcruise' ? { code: 0, signal: null, stdout: argv.includes('--version') ? '1.0.0\n' : recorded('alias'), stderr: '' } : run(argv, opts));
  for (const config of ['{ "forbidden": [] }\n', '{ "forbidden": [{ "name": "other", "to": { "path": "x" } }] }\n']) {
    const repo = writeTree(engineTemp(), { '.dependency-cruiser.json': config });
    await assert.rejects(check.check(engineContext({ root, repoRoot: repo, guardrails: [noDb({ match_specifier: true })], run: cruise })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message === 'guardrail S2-DEP-NO-DB sets match_specifier and the dependency-cruiser config has no forbidden rule named no-db');
    assert.deepEqual((await check.check(engineContext({ root, repoRoot: repo, guardrails: [noDb()], run: cruise }))).findings, [], 'without the option the rule is not needed');
  }
});

test('depcruise specifier match: an invalid path pattern of a rule is S2-ENGINE-FAILED naming the rule', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['import'] };
  for (const rule of [{ name: 'bad-to', to: { path: '[' } }, { name: 'bad-from', from: { path: '(' }, to: { path: 'db' } }, { name: 'bad-not', to: { path: 'db', pathNot: '[' } }]) {
    assert.throws(() => matchesSpecifier(rule, 'src/a.ts', dep), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message.startsWith(`dependency-cruiser rule ${rule.name} has an invalid path pattern`), rule.name);
  }
  assert.throws(() => mapDepcruiseOutput(join(SPECIFIER, 'trees', 'alias'), recorded('alias'), [noDb({ match_specifier: true })], [], [{ name: 'no-db', to: { path: '[' } }]), (e) => e instanceof ToolError && /rule no-db/.test(e.message));
});

test('depcruise real tool on the twice tree: one finding with the option, none without', { skip: !HAVE_DEPCRUISE && 'set SQUARE2_TOOLS_REPO to a repository with the real tools installed' }, async () => {
  const resolveBin = (/** @type {string} */ name, /** @type {string} */ pkg) => resolveNodeBin(TOOLS, name, pkg);
  const root = join(SPECIFIER, 'trees', 'twice');
  const plain = await check.check(engineContext({ root, repoRoot: SPECIFIER, guardrails: [noDb()], run, resolveBin }));
  assert.deepEqual(plain.findings, []);
  const withOption = await check.check(engineContext({ root, repoRoot: SPECIFIER, guardrails: [noDb({ match_specifier: true })], run, resolveBin }));
  assert.deepEqual(withOption.findings, [{ guardrail: 'S2-DEP-NO-DB', path: 'src/a.ts', subject: '@lib/db', message: 'imports @lib/db' }]);
});
