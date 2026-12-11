import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { fixtureFiles, fixtureVirtualPath, resolveNodeBin, start } from '../../src/checks/engine-util.mjs';
import { matchesSpecifier } from '../../src/checks/engines/depcruise.mjs';
import { mapEslintOutput } from '../../src/checks/engines/eslint.mjs';
import { mapRuffOutput } from '../../src/checks/engines/ruff.mjs';
import { CHECKS } from '../../src/checks/index.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { cannedRun, recordingRun, resultRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OWN_TYPESCRIPT = join(REPO, 'node_modules', 'typescript');
const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_ESLINT = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'eslint', 'package.json'));
const RUFF = TOOLS && join(TOOLS, 'python', '.venv', 'bin', 'ruff');
const HAVE_RUFF = Boolean(RUFF) && existsSync(RUFF);

/** @param {string} code @param {RegExp} [message] */
const failed = (code, message) => (/** @type {unknown} */ e) => e instanceof ToolError && e.code === code && (!message || message.test(e.message));

/**
 * @template T
 * @param {Record<string, string>} vars
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withEnv(vars, fn) {
  /** @type {Record<string, string | undefined>} */
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const TREE = {
  'eslint.config.mjs': 'export default [];\n',
  '.dependency-cruiser.cjs': "module.exports = { forbidden: [{ name: 'no-vendor', to: { path: '^pg$' } }] };\n",
  'src/a.ts': "import pg from 'pg';\nconsole.log(pg);\n// @ts-ignore\nexport const token = 'MARK';\n",
  'python/a.py': 'import requests  # noqa\n',
};

/** @type {Record<string, import('../../src/model/guardrails.mjs').Guardrail>} */
const ONE = {
  command: guardrail('S2-CMD-ONE', 'command', { argv: ['node', '-e', 'console.log(JSON.stringify({ path: require("node:path").join(process.env.SQUARE2_ROOT, "src/a.ts"), subject: process.cwd() }))'] }),
  depcruise: guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] }),
  eslint: guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['src/**'] }),
  pattern: guardrail('S2-PAT-MARK', 'pattern', { pattern: 'MARK' }),
  ruff: guardrail('S2-PY-ONE', 'ruff', { select: 'TID251' }),
  suppressions: guardrail('S2-SUP-ONE', 'suppressions'),
};

for (const name of Object.keys(ONE)) {
  test(`${name}: a repository and a fixture tree reached through a link give the findings of their real paths`, async () => {
    const real = writeTree(join(engineTemp('square2-link-'), 'real'), TREE);
    const link = join(engineTemp('square2-link-'), 'link');
    symlinkSync(real, link);
    const fixtureReal = writeTree(join(engineTemp('square2-link-fx-'), 'real'), { 'src/a.ts': TREE['src/a.ts'], 'python/a.py': TREE['python/a.py'] });
    const fixtureLink = join(engineTemp('square2-link-fx-'), 'link');
    symlinkSync(fixtureReal, fixtureLink);
    await withEnv({ SQUARE2_TYPESCRIPT: OWN_TYPESCRIPT }, async () => {
      const expected = await CHECKS[name].check(engineContext({ root: real, guardrails: [ONE[name]] }));
      assert.ok(expected.findings.length > 0);
      const rec = recordingRun();
      assert.deepEqual(await CHECKS[name].check(engineContext({ root: link, guardrails: [ONE[name]], run: rec.run })), expected);
      for (const c of rec.calls) assert.ok(!JSON.stringify(c).includes(link), `${name} started a program with the link: ${c.argv.join(' ')}`);
      const fixture = await CHECKS[name].check(engineContext({ root: fixtureReal, repoRoot: real, mode: 'fixture', guardrails: [ONE[name]] }));
      assert.ok(fixture.findings.length > 0);
      assert.deepEqual(await CHECKS[name].check(engineContext({ root: fixtureLink, repoRoot: link, mode: 'fixture', guardrails: [ONE[name]] })), fixture);
      const many = CHECKS[name].checkMany;
      if (many) {
        const viaLink = await many(engineContext({ root: link, repoRoot: link, mode: 'fixture', guardrails: [] }), [{ root: fixtureLink, guardrails: [ONE[name]], files: () => fixtureFiles(fixtureLink) }]);
        assert.deepEqual(viaLink, [fixture]);
      }
    });
  });
}

test('eslint real tool: a repository and a fixture tree reached through a link give their findings', { skip: !HAVE_ESLINT && 'set SQUARE2_TOOLS_REPO' }, async () => {
  const real = writeTree(join(engineTemp('square2-link-'), 'real'), { 'eslint.config.mjs': "export default [{ files: ['**/*.ts'], rules: { 'no-console': 'error' } }];\n", 'src/a.ts': 'console.log(1);\n' });
  const link = join(engineTemp('square2-link-'), 'link');
  symlinkSync(real, link);
  const fixtureReal = writeTree(engineTemp('square2-link-fx-'), { 'x.ts': 'console.log(1);\n' });
  const fixtureLink = join(engineTemp('square2-link-fx-'), 'link');
  symlinkSync(fixtureReal, fixtureLink);
  const resolveBin = (/** @type {string} */ n, /** @type {string} */ p) => resolveNodeBin(TOOLS, n, p);
  const tree = await CHECKS.eslint.check(engineContext({ root: link, guardrails: [ONE.eslint], run, resolveBin }));
  assert.deepEqual(tree.findings.map((f) => [f.path, f.line]), [['src/a.ts', 1]]);
  const fx = await CHECKS.eslint.check(engineContext({ root: fixtureLink, repoRoot: link, mode: 'fixture', guardrails: [ONE.eslint], run, resolveBin }));
  assert.deepEqual(fx.findings.map((f) => [f.path, f.line]), [['x.ts', 1]]);
  assert.equal(realpathSync(link), realpathSync(real));
});

/** @type {[string[], string[]][]} */
const SCOPES = [
  [['app/[[]id[]]/**'], []],
  [['apps/[A-Z]/**'], []],
  [['{apps/web,packages/api}/**'], []],
  [['apps/[!]a]/**'], []],
  [['./apps/**'], []],
  [['apps/{web,api}/**'], ['apps/web/**']],
];

test('eslint: a fixture file is presented inside the scope for every form of a scope glob', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  for (const [scope, exclude] of SCOPES) {
    const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope, exclude });
    const virtual = fixtureVirtualPath(g, 'x.ts');
    assert.ok(virtual !== null && virtual.endsWith('/__square2_fixture__/x.ts'), JSON.stringify(scope));
    const rec = recordingRun();
    const res = await CHECKS.eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [g], run: rec.run }));
    assert.deepEqual(res.findings.map((f) => [f.guardrail, f.path, f.line]), [['S2-LINT-NO-CONSOLE', 'x.ts', 1]], JSON.stringify(scope));
    const lint = rec.calls.find((c) => c.argv.includes('--stdin'));
    assert.equal(lint?.argv[lint.argv.indexOf('--stdin-filename') + 1], join(repo, /** @type {string} */ (virtual)));
  }
  assert.equal(fixtureVirtualPath(guardrail('S2-L', 'eslint', {}, { scope: ['apps/{web,api}/**'], exclude: ['apps/web/**'] }), 'x.ts'), 'apps/api/__square2_fixture__/x.ts');
  assert.equal(fixtureVirtualPath(guardrail('S2-L', 'eslint', {}, { scope: ['src/*.ts'] }), 'x.ts'), 'src/__square2_fixture__x.ts', 'a fixture file without a directory stands beside the files of the scope');
  assert.equal(fixtureVirtualPath(guardrail('S2-L', 'eslint', {}, { scope: ['[.][.]/**'] }), 'x.ts'), null);
});

test('eslint: a fixture file that no path inside the scope can present is S2-ENGINE-FAILED naming the guardrail and the file', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const fixture = writeTree(engineTemp(), { 'lib/x.ts': 'console.log(1);\n' });
  const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['apps/**'], exclude: ['**/lib/**'] });
  await assert.rejects(CHECKS.eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [g] })), failed('S2-ENGINE-FAILED', /^guardrail S2-LINT-NO-CONSOLE: no path inside its scope can present the fixture file lib\/x\.ts \(scope: apps\/\*\*\)$/));
});

test('depcruise specifier match: a path pattern that is no text and no list of texts is S2-ENGINE-FAILED naming the rule', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['import'] };
  for (const rule of [{ name: 'num-to', to: { path: 123 } }, { name: 'obj-to', to: { path: {} } }, { name: 'mixed-list', to: { path: ['db', 4] } }, { name: 'obj-from', from: { path: {} }, to: { path: 'db' } }, { name: 'obj-not', to: { path: 'db', pathNot: { x: 1 } } }]) {
    assert.throws(() => matchesSpecifier(/** @type {any} */ (rule), 'src/a.ts', dep), failed('S2-ENGINE-FAILED', new RegExp(`^dependency-cruiser rule ${rule.name} has a path pattern that is no text and no list of texts`)), rule.name);
  }
});

test('depcruise specifier match: an empty list matches nothing', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['import'] };
  assert.equal(matchesSpecifier({ name: 'x', to: { path: [] } }, 'src/a.ts', dep), false);
  assert.equal(matchesSpecifier({ name: 'x', from: { path: [] }, to: { path: 'db' } }, 'src/a.ts', dep), false);
  assert.equal(matchesSpecifier({ name: 'x', from: { pathNot: [] }, to: { path: 'db' } }, 'src/a.ts', dep), true);
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'db', pathNot: [] } }, 'src/a.ts', dep), true);
});

test('depcruise specifier match: the groups of from.path keep their numbers', () => {
  const rule = { name: 'x', from: { path: '^(?:apps/([^/]+)|packages/([^/]+))/' }, to: { path: '^@$2/' } };
  assert.equal(matchesSpecifier(rule, 'packages/lib/a.ts', { module: '@lib/db' }), true);
  assert.equal(matchesSpecifier(rule, 'packages/web/a.ts', { module: '@lib/db' }), false);
  assert.equal(matchesSpecifier({ ...rule, to: { path: '^@$1/' } }, 'packages/lib/a.ts', { module: '@lib/db' }), false, 'a group that did not take part stays $1');
  assert.equal(matchesSpecifier({ ...rule, to: { path: '^@$1/' } }, 'packages/lib/a.ts', { module: '@$1/db' }), false);
  assert.equal(matchesSpecifier({ ...rule, to: { path: '^@\\$1/' } }, 'packages/lib/a.ts', { module: '@$1/db' }), true);
});

test('depcruise: a configuration that prints before and after the result is read', async () => {
  const dir = writeTree(engineTemp(), {
    '.dependency-cruiser.cjs': "console.log('hello');\nprocess.on('exit', () => process.stdout.write('goodbye\\n'));\nmodule.exports = { forbidden: [{ name: 'no-vendor', to: { path: '^pg$' } }] };\n",
    'src/a.ts': "import pg from 'pg';\n",
  });
  const rec = recordingRun();
  const res = await CHECKS.depcruise.check(engineContext({ root: dir, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })], run: rec.run }));
  assert.deepEqual(res.findings.map((f) => f.subject), ['pg']);
  assert.equal(rec.calls.filter((c) => c.argv.includes('--eval')).length, 1);
});

test('suppressions: a typescript package that prints before and after the result is read; no result line is "printed no result"', async () => {
  const repo = writeTree(engineTemp(), {
    'package.json': '{}',
    'node_modules/typescript/package.json': '{ "name": "typescript", "version": "0.0.0-stand-in", "main": "index.js" }',
    'node_modules/typescript/index.js': `console.log('hello');\nprocess.on('exit', () => process.stdout.write('goodbye\\n'));\nconst real = require(${JSON.stringify(join(OWN_TYPESCRIPT, 'lib', 'typescript.js'))});\nmodule.exports = { ...real, version: '0.0.0-stand-in' };\n`,
    'apps/a.ts': '// @ts-ignore\nexport {};\n',
  });
  const g = guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] });
  const res = await CHECKS.suppressions.check(engineContext({ root: repo, guardrails: [g], run }));
  assert.equal(res.version, 'typescript 0.0.0-stand-in');
  assert.deepEqual(res.findings.map((f) => f.subject), ['@ts-ignore']);
  await assert.rejects(CHECKS.suppressions.check(engineContext({ root: repo, guardrails: [g], run: cannedRun({ stdout: '{"typescript":"5","files":[[]]}\n' }) })), failed('S2-ENGINE-FAILED', /^the TypeScript lexer of suppressions printed no result$/));
  const ok = await CHECKS.suppressions.check(engineContext({ root: repo, guardrails: [g], run: resultRun('hello\n{"typescript":"5","files":[[]]}\ngoodbye', 1) }));
  assert.equal(ok.version, 'typescript 5');
});

test('eslint: results and messages that cannot be read, and a file that ESLint could not parse, are S2-ENGINE-FAILED', () => {
  const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' });
  const bad = [
    [{ messages: [] }],
    [{ filePath: '/r/a.ts' }],
    [{ filePath: '/r/a.ts', messages: {} }],
    [null],
    [{ filePath: '/r/a.ts', messages: [null] }],
    [{ filePath: '/r/a.ts', messages: [{ ruleId: 'no-console', line: 1 }] }],
    [{ filePath: '/r/a.ts', messages: [{ ruleId: 7, message: 'x' }] }],
  ];
  for (const doc of bad) assert.throws(() => mapEslintOutput('/r', JSON.stringify(doc), [g], []), failed('S2-ENGINE-FAILED'), JSON.stringify(doc));
  const fatal = [{ filePath: '/r/src/a.ts', messages: [{ ruleId: null, fatal: true, severity: 2, line: 1, message: 'Parsing error: Unexpected token )' }] }];
  assert.throws(() => mapEslintOutput('/r', JSON.stringify(fatal), [g], []), failed('S2-ENGINE-FAILED', /^eslint could not parse src\/a\.ts: Parsing error: Unexpected token \)$/));
  const good = [{ filePath: '/r/a.ts', messages: [{ ruleId: 'no-console', line: 3, message: 'Unexpected console statement.' }, { ruleId: null, severity: 1, message: 'Unused eslint-disable directive.' }] }];
  assert.deepEqual(mapEslintOutput('/r', JSON.stringify(good), [g], []), [{ guardrail: 'S2-LINT-NO-CONSOLE', path: 'a.ts', line: 3, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }]);
});

test('eslint engine: a file that ESLint could not parse fails the run, in a tree and in a fixture', async () => {
  const dir = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n', 'src/a.ts': 'x(\n' });
  const out = (/** @type {string} */ fp) => JSON.stringify([{ filePath: fp, messages: [{ ruleId: null, fatal: true, message: 'Parsing error: Expression expected' }] }]);
  /** @type {import('../../src/base/process.mjs').Run} */
  const parsing = async (argv) => {
    if (argv.includes('--version')) return { code: 0, signal: null, stdout: '1\n', stderr: '' };
    const fp = argv.includes('--stdin') ? argv[argv.indexOf('--stdin-filename') + 1] : argv[argv.length - 1];
    return { code: 1, signal: null, stdout: out(fp), stderr: '' };
  };
  await assert.rejects(CHECKS.eslint.check(engineContext({ root: dir, guardrails: [ONE.eslint], run: parsing })), failed('S2-ENGINE-FAILED', /^eslint could not parse src\/a\.ts: Parsing error: Expression expected$/));
  const fixture = writeTree(engineTemp(), { 'src/a.ts': 'x(\n' });
  await assert.rejects(CHECKS.eslint.check(engineContext({ root: fixture, repoRoot: dir, mode: 'fixture', guardrails: [ONE.eslint], run: parsing })), failed('S2-ENGINE-FAILED', /^eslint could not parse src\/a\.ts: Parsing error/));
});

test('ruff: diagnostics that cannot be read, and a file that ruff could not parse, are S2-ENGINE-FAILED', async () => {
  const g = guardrail('S2-PY-X', 'ruff', { select: 'TID251' }, { scope: ['python/**'] });
  const bad = [
    [{ code: 'TID251', message: 'x', location: { row: 1, column: 1 } }],
    [{ code: 'TID251', filename: '/r/python/a.py', location: { row: 1, column: 1 } }],
    [{ code: 'TID251', filename: '/r/python/a.py', message: 'x' }],
    [{ code: 'TID251', filename: '/r/python/a.py', message: 'x', location: { column: 1 } }],
    [{ code: 3, filename: '/r/python/a.py', message: 'x', location: { row: 1, column: 1 } }],
    [null],
  ];
  for (const doc of bad) assert.throws(() => mapRuffOutput('/r', JSON.stringify(doc), g, []), failed('S2-ENGINE-FAILED'), JSON.stringify(doc));
  const syntax = [{ code: null, filename: '/r/python/a.py', message: 'SyntaxError: Expected an expression', location: { row: 1, column: 5 } }];
  assert.throws(() => mapRuffOutput('/r', JSON.stringify(syntax), g, []), failed('S2-ENGINE-FAILED', /^ruff could not parse python\/a\.py: SyntaxError: Expected an expression$/));
  for (const code of ['invalid-syntax', 'E999']) {
    assert.throws(() => mapRuffOutput('/r', JSON.stringify([{ ...syntax[0], code, message: 'unexpected EOF while parsing' }]), g, []), failed('S2-ENGINE-FAILED', /^ruff could not parse python\/a\.py: unexpected EOF while parsing$/), code);
  }
  const dir = writeTree(engineTemp(), { 'python/a.py': 'x = (\n' });
  const ctx = engineContext({ root: dir, guardrails: [g], run: async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: 'ruff 1\n', stderr: '' } : { code: 0, signal: null, stdout: JSON.stringify([{ ...syntax[0], filename: join(dir, 'python', 'a.py') }]), stderr: '' }) });
  await assert.rejects(CHECKS.ruff.check(ctx), failed('S2-ENGINE-FAILED', /^ruff could not parse python\/a\.py: SyntaxError/));
});

test('depcruise: violations and modules that cannot be read are S2-ENGINE-FAILED', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.json': '{ "forbidden": [{ "name": "no-vendor", "to": { "path": "^pg$" } }] }\n', 'src/a.ts': "import pg from 'pg';\n" });
  const outputs = [
    { summary: { violations: [{ from: 'src/a.ts', to: 'pg' }] } },
    { summary: { violations: [{ from: 'src/a.ts', rule: { name: 'no-vendor' } }] } },
    { summary: { violations: [null] } },
    { summary: { violations: [{ from: 'src/a.ts', to: 'pg', unresolvedTo: 4, rule: { name: 'no-vendor' } }] } },
  ];
  for (const doc of outputs) {
    await assert.rejects(CHECKS.depcruise.check(engineContext({ root, guardrails: [ONE.depcruise], run: cannedRun({ stdout: JSON.stringify(doc) }) })), failed('S2-ENGINE-FAILED'), JSON.stringify(doc));
  }
  const specifier = guardrail('S2-DEP-NO-VENDOR', 'depcruise', { match_specifier: true }, { scope: ['src/**'] });
  for (const modules of [[{ source: 'src/a.ts' }], [null], [{ source: 'src/a.ts', dependencies: [{ resolved: 'pg' }] }]]) {
    await assert.rejects(CHECKS.depcruise.check(engineContext({ root, guardrails: [specifier], run: cannedRun({ stdout: JSON.stringify({ modules, summary: { violations: [] } }) }) })), failed('S2-ENGINE-FAILED'), JSON.stringify(modules));
  }
});

test('eslint real tool: a file with a syntax error in scope is S2-ENGINE-FAILED', { skip: !HAVE_ESLINT && 'set SQUARE2_TOOLS_REPO' }, async () => {
  const dir = writeTree(engineTemp(), { 'eslint.config.mjs': "export default [{ files: ['**/*.js'], rules: { 'no-console': 'error' } }];\n", 'src/a.js': 'const x = (;\n' });
  const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['src/**'] });
  await assert.rejects(CHECKS.eslint.check(engineContext({ root: dir, guardrails: [g], run, resolveBin: (n, p) => resolveNodeBin(TOOLS, n, p) })), failed('S2-ENGINE-FAILED', /^eslint could not parse src\/a\.js: Parsing error/));
});

test('ruff real tool: a file with a syntax error in scope is S2-ENGINE-FAILED', { skip: !HAVE_RUFF && 'set SQUARE2_TOOLS_REPO to a repository with python/.venv/bin/ruff' }, async () => {
  const dir = writeTree(engineTemp(), { 'python/a.py': 'x = (\n' });
  const g = guardrail('S2-PY-X', 'ruff', { select: 'TID251' }, { scope: ['python/**'] });
  await assert.rejects(CHECKS.ruff.check(engineContext({ root: dir, guardrails: [g], policy: { engines: { ruff: { command: [RUFF] } } }, run })), failed('S2-ENGINE-FAILED', /^ruff could not parse python\/a\.py: /));
});

test('start: the time limit is named only after it has passed; another stop names its signal; a missing working directory is named', async () => {
  const dir = engineTemp();
  await assert.rejects(start(run, [process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")'], { cwd: dir }, { label: 'the program' }), failed('S2-ENGINE-FAILED', /^the program was stopped by SIGKILL$/));
  await assert.rejects(start(run, [process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { cwd: dir, timeoutMs: 150 }, { label: 'the program' }), failed('S2-ENGINE-FAILED', /^the program was stopped by SIGTERM: the time limit of 0\.15 s ran out$/));
  /** @type {import('../../src/base/process.mjs').Run} */
  const late = (_argv, opts) => new Promise((done) => setTimeout(() => done({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true }), (opts.timeoutMs ?? 0) + 20));
  await assert.rejects(start(late, ['x'], { cwd: dir, timeoutMs: 30 }), failed('S2-ENGINE-FAILED', /time limit of 0\.03 s ran out/));
  const missing = join(dir, 'gone');
  await assert.rejects(start(run, [process.execPath, '-e', ''], { cwd: missing }, { label: 'the program' }), failed('S2-ENGINE-FAILED', new RegExp(`^cannot run the program: the working directory ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist$`)));
  await assert.rejects(start(run, ['square2-no-such-tool-xyz'], { cwd: dir }), failed('S2-ENGINE-MISSING'));
});
