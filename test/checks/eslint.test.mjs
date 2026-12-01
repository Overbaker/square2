import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../../src/base/process.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fixtureFiles, resolveNodeBin } from '../../src/checks/engine-util.mjs';
import { check, fixtureVirtualPath, mapEslintOutput } from '../../src/checks/engines/eslint.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_ESLINT = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'eslint', 'package.json'));

const noConsole = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['apps/**'] });

test('eslint: maps messages of the configured rule', () => {
  const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' });
  const out = JSON.stringify([{ filePath: '/r/a.ts', messages: [
    { ruleId: 'no-console', line: 3, column: 5, message: 'Unexpected console statement.' },
    { ruleId: 'no-undef', line: 4, column: 1, message: 'x is not defined' },
    { ruleId: null, severity: 1, message: 'Unused eslint-disable directive (no problems were reported).' },
  ] }]);
  assert.deepEqual(mapEslintOutput('/r', out, [g], []), [{ guardrail: 'S2-LINT-NO-CONSOLE', path: 'a.ts', line: 3, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }]);
  assert.throws(() => mapEslintOutput('/r', '{', [g], []), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
  assert.throws(() => mapEslintOutput('/r', '{}', [g], []), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
});

test('eslint: fixtures use a virtual path inside the guardrail scope', () => {
  const g = guardrail('S2-L-X', 'eslint', { rule: 'no-console' }, { scope: ['apps/**', 'libs/**'] });
  assert.equal(fixtureVirtualPath(g, 'apps/x/a.ts'), 'apps/__square2_fixture__/apps/x/a.ts');
  assert.equal(fixtureVirtualPath({ ...g, scope: ['**/*.ts'] }, 'a.ts'), '__square2_fixture__/a.ts');
});

test('eslint: the root config is always given explicitly; a tree is linted in place with files after --', async () => {
  const dir = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n', 'apps/a.ts': 'console.log(1);\n', 'apps/b.md': 'console.log(1)\n', 'libs/c.ts': 'console.log(1);\n' });
  const rec = recordingRun();
  const res = await check.check(engineContext({ root: dir, guardrails: [noConsole], run: rec.run }));
  assert.deepEqual(res, { findings: [{ guardrail: 'S2-LINT-NO-CONSOLE', path: 'apps/a.ts', line: 1, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }], version: 'fake-eslint 0.0.0-fake', unknown: [] });
  const lint = rec.calls.filter((c) => !c.argv.includes('--version'));
  assert.equal(lint.length, 1);
  const argv = lint[0].argv;
  assert.equal(argv[argv.indexOf('--config') + 1], join(dir, 'eslint.config.mjs'));
  assert.ok(!argv.includes('--no-ignore') && argv.indexOf('--') > argv.indexOf('--config'));
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [join(dir, 'apps', 'a.ts')]);
  assert.equal(lint[0].opts.cwd, dir);
});

test('eslint: fixture trees go through --stdin under a virtual path, with one start of the tool for each fixture file', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const bad = writeTree(engineTemp(), { 'apps/x/a.ts': 'console.log(1);\n', 'notes.md': 'console.log' });
  const good = writeTree(engineTemp(), { 'apps/x/a.ts': 'export const ok = 1;\n' });
  const other = guardrail('S2-LINT-NO-DEBUGGER', 'eslint', { rule: 'no-debugger' }, { scope: ['apps/**'] });
  const rec = recordingRun();
  const ctx = engineContext({ root: repo, mode: 'fixture', guardrails: [], run: rec.run });
  const results = await check.checkMany?.(ctx, [
    { root: bad, guardrails: [noConsole], files: () => fixtureFiles(bad) },
    { root: good, guardrails: [noConsole], files: () => fixtureFiles(good) },
    { root: bad, guardrails: [other], files: () => fixtureFiles(bad) },
  ]);
  assert.deepEqual(results?.map((r) => r.findings), [
    [{ guardrail: 'S2-LINT-NO-CONSOLE', path: 'apps/x/a.ts', line: 1, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }],
    [],
    [],
  ]);
  const lint = rec.calls.filter((c) => !c.argv.includes('--version'));
  assert.equal(lint.length, 3, 'one stdin call for each fixture file');
  for (const c of lint) {
    assert.ok(c.argv.includes('--no-ignore') && c.argv.includes('--stdin') && c.opts.cwd === repo);
    assert.equal(c.argv[c.argv.indexOf('--stdin-filename') + 1], join(repo, 'apps', '__square2_fixture__', 'apps', 'x', 'a.ts'));
  }
});

test('eslint: a guardrail without options.rule and a missing config are engine errors', async () => {
  const dir = writeTree(engineTemp(), { 'apps/a.ts': 'console.log(1);\n' });
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [guardrail('S2-LINT-X', 'eslint', {})] })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /has no options\.rule/.test(e.message));
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [noConsole] })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && /no ESLint config/.test(e.message));
  writeTree(dir, { 'lint/config.mjs': 'export default [];\n' });
  const res = await check.check(engineContext({ root: dir, guardrails: [noConsole], policy: { engines: { eslint: { config: 'lint/config.mjs' } } } }));
  assert.equal(res.findings.length, 1);
});

test('eslint real tool: scoped config globs apply to a fixture tree outside the repository', { skip: !HAVE_ESLINT && 'set SQUARE2_TOOLS_REPO' }, async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': "export default [{ files: ['apps/**/*.ts'], rules: { 'no-console': 'error' } }];\n", 'apps/a/x.ts': 'console.log(1);\n' });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  const resolveBin = (/** @type {string} */ n, /** @type {string} */ p) => resolveNodeBin(TOOLS, n, p);
  const tree = await check.check(engineContext({ root: repo, guardrails: [noConsole], run, resolveBin }));
  assert.deepEqual(tree.findings.map((f) => [f.path, f.line, f.subject]), [['apps/a/x.ts', 1, 'Unexpected console statement.']]);
  const fx = await check.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [noConsole], run, resolveBin }));
  assert.deepEqual(fx.findings.map((f) => [f.path, f.line]), [['x.ts', 1]]);
});
