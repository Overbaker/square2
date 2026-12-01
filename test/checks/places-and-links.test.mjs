import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { relativeToRoot, resolveNodeBin, tokenLine } from '../../src/checks/engine-util.mjs';
import { matchesSpecifier } from '../../src/checks/engines/depcruise.mjs';
import { check as eslint, fixtureVirtualPath } from '../../src/checks/engines/eslint.mjs';
import { check as pattern } from '../../src/checks/engines/pattern.mjs';
import { check as ruff, mapRuffOutput } from '../../src/checks/engines/ruff.mjs';
import { check as suppressions } from '../../src/checks/engines/suppressions.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun, recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_ESLINT = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'eslint', 'package.json'));
const RUFF = TOOLS && join(TOOLS, 'python', '.venv', 'bin', 'ruff');
const HAVE_RUFF = Boolean(RUFF) && existsSync(RUFF);

/** @param {string} code @param {RegExp} [message] */
const failed = (code, message) => (/** @type {unknown} */ e) => e instanceof ToolError && e.code === code && (!message || message.test(e.message));

/** @param {string[]} scope @param {string[]} [exclude] */
const noConsole = (scope, exclude = []) => guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope, exclude });

/** @type {[string[], string[]][]} */
const SCOPES = [
  [['apps/**/src/**'], []],
  [['**/src/**'], []],
  [['{apps/web/**,packages/api/**}'], []],
  [['src/*.ts'], []],
  [['*.ts'], []],
  [['apps/*/src/*.ts'], []],
  [['src/index.ts'], []],
  [['apps/*/src/**/*.ts'], ['apps/a/**']],
];

test('eslint: a fixture file with one violation gives one finding for every form of scope', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  for (const [scope, exclude] of SCOPES) {
    const g = noConsole(scope, exclude);
    const rec = recordingRun();
    const res = await eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [g], run: rec.run }));
    assert.deepEqual(res.findings.map((f) => [f.guardrail, f.path, f.line]), [['S2-LINT-NO-CONSOLE', 'x.ts', 1]], JSON.stringify(scope));
    const virtual = /** @type {string} */ (fixtureVirtualPath(g, 'x.ts'));
    const lint = rec.calls.find((c) => c.argv.includes('--stdin'));
    assert.equal(lint?.argv[lint.argv.indexOf('--stdin-filename') + 1], join(repo, virtual), JSON.stringify(scope));
  }
  assert.equal(fixtureVirtualPath(noConsole(['apps/**/src/**']), 'x.ts'), 'apps/src/__square2_fixture__/x.ts');
  assert.equal(fixtureVirtualPath(noConsole(['{apps/web/**,packages/api/**}'], ['apps/**']), 'x.ts'), 'packages/api/__square2_fixture__/x.ts');
  assert.equal(fixtureVirtualPath(noConsole(['src/*.ts']), 'x.ts'), 'src/__square2_fixture__x.ts');
  assert.equal(fixtureVirtualPath(noConsole(['src/*.ts']), 'lib/x.ts'), 'src/a.ts');
  assert.equal(fixtureVirtualPath(noConsole(['src/index.ts']), 'x.ts'), 'src/index.ts');
  assert.equal(fixtureVirtualPath(noConsole(['apps/*/src/**/*.ts'], ['apps/a/**']), 'x.ts'), 'apps/0/src/__square2_fixture__/x.ts');
});

test('eslint: a scope whose class matches dots never gives a path outside the repository', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  for (const scope of [['[.][.]/**'], ['apps/[.][.]/[.][.]/**'], ['{[.][.],..x}/**']]) {
    const virtual = fixtureVirtualPath(noConsole(scope), 'x.ts');
    if (virtual !== null) {
      const p = posix.normalize(virtual);
      assert.ok(p !== '..' && !p.startsWith('../') && !posix.isAbsolute(p), `${scope} ${virtual}`);
      continue;
    }
    const rec = recordingRun();
    await assert.rejects(eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [noConsole(scope)], run: rec.run })), failed('S2-ENGINE-FAILED', /no path inside its scope can present the fixture file x\.ts \(scope: /));
    assert.equal(rec.calls.filter((c) => c.argv.includes('--stdin')).length, 0);
  }
  assert.equal(fixtureVirtualPath(noConsole(['{[.][.],..x}/**']), 'x.ts'), '..x/__square2_fixture__/x.ts');
});

test('eslint real tool: fixtures of the scopes src/*.ts and apps/**/src/** give their finding', { skip: !HAVE_ESLINT && 'set SQUARE2_TOOLS_REPO' }, async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': "export default [{ files: ['**/*.ts'], rules: { 'no-console': 'error' } }];\n" });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  const resolveBin = (/** @type {string} */ n, /** @type {string} */ p) => resolveNodeBin(TOOLS, n, p);
  for (const scope of [['src/*.ts'], ['apps/**/src/**']]) {
    const res = await eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [noConsole(scope)], run, resolveBin }));
    assert.deepEqual(res.findings.map((f) => [f.path, f.line]), [['x.ts', 1]], JSON.stringify(scope));
  }
});

test('depcruise specifier match: a path or pathNot that is there and is no text and no list of texts is S2-ENGINE-FAILED, whatever its value', () => {
  const dep = { module: '@lib/db', resolved: 'lib/db.ts', dependencyTypes: ['import'] };
  /** @param {string} side @param {string} key @param {unknown} value */
  const ruleWith = (side, key, value) => {
    /** @type {any} */
    const rule = { name: `bad-${side}-${key}`, from: {}, to: { path: 'db' } };
    rule[side] = { ...rule[side], [key]: value };
    return rule;
  };
  for (const side of ['from', 'to']) {
    for (const key of ['path', 'pathNot']) {
      for (const value of [false, 0, null]) {
        const rule = ruleWith(side, key, value);
        assert.throws(() => matchesSpecifier(rule, 'src/a.ts', dep), failed('S2-ENGINE-FAILED', new RegExp(`^dependency-cruiser rule ${rule.name} has a path pattern that is no text and no list of texts`)), `${side}.${key} ${value}`);
        assert.throws(() => matchesSpecifier(rule, 'src/a.ts', { ...dep, module: './db' }), failed('S2-ENGINE-FAILED'), `${side}.${key} ${value} with a relative specifier`);
      }
    }
  }
  assert.equal(matchesSpecifier(ruleWith('from', 'path', ''), 'src/a.ts', dep), true, "'' is a pattern that matches every file");
  assert.equal(matchesSpecifier(ruleWith('from', 'pathNot', ''), 'src/a.ts', dep), false, "'' as pathNot excludes every file");
  assert.equal(matchesSpecifier(ruleWith('to', 'path', ''), 'src/a.ts', dep), true, "'' matches every specifier");
  assert.equal(matchesSpecifier(ruleWith('to', 'pathNot', ''), 'src/a.ts', dep), false, "'' as pathNot excludes every specifier");
  assert.equal(matchesSpecifier({ name: 'x', to: { path: 'db' } }, 'src/a.ts', dep), true, 'a missing from is skipped');
  assert.equal(matchesSpecifier({ name: 'x', from: { path: 'src' } }, 'src/a.ts', dep), false, 'a missing to.path matches nothing');
});

/**
 * A tree with `python/alias.py` and `src/alias.ts` as links to files in `shared/`.
 * @returns {string}
 */
function linkedTree() {
  const root = writeTree(engineTemp('square2-inner-link-'), {
    'eslint.config.mjs': 'export default [];\n',
    'shared/real.py': 'import requests\n',
    'shared/real.ts': 'console.log(1);\n',
  });
  mkdirSync(join(root, 'python'));
  mkdirSync(join(root, 'src'));
  symlinkSync('../shared/real.py', join(root, 'python', 'alias.py'));
  symlinkSync('../shared/real.ts', join(root, 'src', 'alias.ts'));
  return root;
}

test('relativeToRoot: a link inside the tree keeps its own name; a root reached through a link is still resolved', () => {
  const root = linkedTree();
  assert.equal(relativeToRoot(root, join(root, 'python', 'alias.py')), 'python/alias.py');
  const link = join(engineTemp('square2-root-link-'), 'link');
  symlinkSync(root, link);
  assert.equal(relativeToRoot(root, join(link, 'python', 'alias.py')), 'python/alias.py');
  assert.equal(relativeToRoot(link, join(root, 'shared', 'real.py')), 'shared/real.py');
});

test('ruff and eslint: a link inside the tree to another file of the tree is reported under its own name', async () => {
  const root = linkedTree();
  const py = (/** @type {string[]} */ scope) => guardrail('S2-PY-ONE', 'ruff', { select: 'TID251' }, { scope });
  assert.deepEqual((await ruff.check(engineContext({ root, guardrails: [py(['python/**'])], run: fakeRun }))).findings.map((f) => f.path), ['python/alias.py']);
  assert.deepEqual((await ruff.check(engineContext({ root, guardrails: [py(['**'])], run: fakeRun }))).findings.map((f) => f.path).sort(), ['python/alias.py', 'shared/real.py']);
  const lint = (/** @type {string[]} */ scope) => guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope });
  assert.deepEqual((await eslint.check(engineContext({ root, guardrails: [lint(['src/**'])], run: fakeRun }))).findings.map((f) => f.path), ['src/alias.ts']);
  assert.deepEqual((await eslint.check(engineContext({ root, guardrails: [lint(['**/*.ts'])], run: fakeRun }))).findings.map((f) => f.path).sort(), ['shared/real.ts', 'src/alias.ts']);
});

test('ruff: a file that ruff cannot read is S2-ENGINE-FAILED naming the file (E902, and the warning of a narrowed selection)', async () => {
  const g = guardrail('S2-PY-X', 'ruff', {}, { scope: ['python/**'] });
  const e902 = [{ code: 'E902', filename: '/r/python/a.py', message: 'stream did not contain valid UTF-8', location: { row: 1, column: 1 }, name: 'io-error' }];
  assert.throws(() => mapRuffOutput('/r', JSON.stringify(e902), g, []), failed('S2-ENGINE-FAILED', /^ruff could not read python\/a\.py: stream did not contain valid UTF-8$/));
  const dir = writeTree(engineTemp(), { 'python/a.py': 'x = 1\n' });
  /** @param {string} stdout @param {string} stderr */
  const recorded = (stdout, stderr) => /** @type {import('../../src/base/process.mjs').Run} */ (async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: 'ruff 1\n', stderr: '' } : { code: 0, signal: null, stdout, stderr }));
  await assert.rejects(ruff.check(engineContext({ root: dir, guardrails: [g], run: recorded(JSON.stringify([{ ...e902[0], filename: join(dir, 'python', 'a.py') }]), '') })), failed('S2-ENGINE-FAILED', /^ruff could not read python\/a\.py: stream did not contain valid UTF-8$/));
  await assert.rejects(ruff.check(engineContext({ root: dir, repoRoot: dir, guardrails: [{ ...g, check: { engine: 'ruff', options: { select: 'TID251' } } }], run: recorded('[]', 'warning: Failed to lint python/a.py: stream did not contain valid UTF-8\n') })), failed('S2-ENGINE-FAILED', /^ruff could not read python\/a\.py$/));
  const warned = engineContext({ root: dir, repoRoot: dir, guardrails: [{ ...g, check: { engine: 'ruff', options: { select: 'TID251' } } }], run: recorded('[]', 'warning: Failed to lint python/a.py: stream did not contain valid UTF-8\n') });
  await assert.rejects(ruff.check(warned), failed('S2-ENGINE-FAILED'));
  assert.deepEqual(warned.notices, ['ruff: python/a.py: stream did not contain valid UTF-8']);
});

test('ruff real tool: a file that is not valid UTF-8 is S2-ENGINE-FAILED, with the default and with a narrowed selection', { skip: !HAVE_RUFF && 'set SQUARE2_TOOLS_REPO to a repository with python/.venv/bin/ruff' }, async () => {
  const dir = engineTemp();
  mkdirSync(join(dir, 'python'));
  writeFileSync(join(dir, 'python', 'a.py'), Buffer.from([0x78, 0x20, 0x3d, 0x20, 0x22, 0xff, 0xfe, 0x22, 0x0a]));
  for (const options of [{}, { select: 'TID251' }]) {
    const g = guardrail('S2-PY-X', 'ruff', options, { scope: ['python/**'] });
    await assert.rejects(ruff.check(engineContext({ root: dir, guardrails: [g], policy: { engines: { ruff: { command: [RUFF] } } }, run })), failed('S2-ENGINE-FAILED', options.select ? /^ruff could not read python\/a\.py$/ : /^ruff could not read python\/a\.py: stream did not contain valid UTF-8$/), JSON.stringify(options));
  }
  const narrowed = engineContext({ root: dir, guardrails: [guardrail('S2-PY-X', 'ruff', { select: 'TID251' }, { scope: ['python/**'] })], policy: { engines: { ruff: { command: [RUFF] } } }, run });
  await assert.rejects(ruff.check(narrowed), failed('S2-ENGINE-FAILED'));
  assert.deepEqual(narrowed.notices, ['ruff: python/a.py: stream did not contain valid UTF-8']);
});

test('the result of a second program is read only when exactly one line starts with the token', async () => {
  assert.equal(tokenLine('a\nT{"x":1}\nb', 'T'), '{"x":1}');
  assert.equal(tokenLine('T{"x":1}\nT{"x":2}', 'T'), null);
  assert.equal(tokenLine('nothing', 'T'), null);
  const root = writeTree(engineTemp(), { 'apps/a.ts': '// @ts-ignore\nexport {};\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const twice = async (argv, opts) => {
    if (!argv.includes('--eval')) return fakeRun(argv, opts);
    const token = argv[argv.indexOf('--') + 1];
    return { code: 0, signal: null, stdout: `${token}{"typescript":"5","files":[[]]}\n${token}{"typescript":"6","files":[[]]}\n`, stderr: '' };
  };
  await assert.rejects(suppressions.check(engineContext({ root, repoRoot: REPO, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run: twice })), failed('S2-ENGINE-FAILED', /^the TypeScript lexer of suppressions printed no result$/));
});

test('pattern: a file in scope that cannot be read is S2-ENGINE-FAILED naming the file', async () => {
  const root = writeTree(engineTemp(), { 'src/a.ts': 'MARK\n' });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-PAT-MARK', 'pattern', { pattern: 'MARK' })] });
  ctx.files = async () => ['src/a.ts', 'src/gone.ts'];
  await assert.rejects(pattern.check(ctx), failed('S2-ENGINE-FAILED', /^cannot read src\/gone\.ts: ENOENT$/));
});
