import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/base/process.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fixtureFiles, resolveNodeBin } from '../../src/checks/engine-util.mjs';
import { buildView, check, mapOxlintOutput, oxlintRuleKey } from '../../src/checks/engines/oxlint.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun, recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_OXLINT = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'oxlint', 'package.json'));

const noConsole = guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }, { scope: ['apps/**'] });

/** @param {string} code @returns {(e: unknown) => boolean} */
const toolError = (code) => (e) => e instanceof ToolError && e.code === code && e.instead !== '';

/** @returns {string[]} the temporary directories of the engine that exist now */
const views = () => readdirSync(realpathSync(tmpdir())).filter((n) => n.startsWith('square2-oxlint-'));

test('oxlint: one name for a rule, as a config writes it and as the output writes it', () => {
  const same = [
    ['no-console', 'eslint/no-console', 'eslint(no-console)'],
    ['typescript/no-explicit-any', '@typescript-eslint/no-explicit-any', 'typescript(no-explicit-any)', 'typescript-eslint(no-explicit-any)'],
    ['nextjs/no-img-element', '@next/next/no-img-element', 'next(no-img-element)', 'eslint-plugin-next(no-img-element)'],
    ['react/rules-of-hooks', 'react-hooks/rules-of-hooks', 'react-hooks(rules-of-hooks)'],
    ['jsx-a11y/alt-text', 'jsx_a11y/alt-text', 'eslint-plugin-jsx-a11y(alt-text)'],
    ['react-perf/jsx-no-new-object-as-prop', 'react_perf/jsx-no-new-object-as-prop', 'react-perf(jsx-no-new-object-as-prop)'],
    ['import/no-cycle', 'import-x/no-cycle', 'eslint-plugin-import(no-cycle)'],
    ['unicorn/no-null', 'eslint-plugin-unicorn(no-null)', 'unicorn(no-null)'],
    ['@scope/foo/bar', '@scope/eslint-plugin-foo/bar', '@scope/foo(bar)'],
    ['@scope/bar', '@scope/eslint-plugin/bar', '@scope(bar)'],
    ['mine/rule', 'eslint-plugin-mine/rule', 'oxlint-plugin-mine/rule', 'mine(rule)'],
  ];
  for (const names of same) {
    const keys = names.map(oxlintRuleKey);
    assert.deepEqual(keys, names.map(() => keys[0]), names.join(' '));
  }
  assert.notEqual(oxlintRuleKey('jest/no-focused-tests'), oxlintRuleKey('vitest(no-focused-tests)'));
  assert.notEqual(oxlintRuleKey('no-console'), oxlintRuleKey('unicorn(no-console)'));
});

test('oxlint: maps the diagnostics of the configured rule; a diagnostic without a code is a file it could not parse', () => {
  const g = guardrail('S2-OX-ANY', 'oxlint', { rule: '@typescript-eslint/no-explicit-any' });
  const warn = guardrail('S2-OX-DEBUGGER', 'oxlint', { rule: 'no-debugger' });
  const out = JSON.stringify({ diagnostics: [
    { message: 'Unexpected `any`. Specify a different type.', code: 'typescript(no-explicit-any)', severity: 'error', filename: 'src/a.ts', labels: [{ span: { offset: 9, length: 3, line: 3, column: 10 } }] },
    { message: 'Unexpected console statement.', code: 'eslint(no-console)', severity: 'error', filename: 'src/a.ts', labels: [{ span: { line: 1 } }] },
    { message: '`debugger` statement is not allowed', code: 'eslint(no-debugger)', severity: 'warning', filename: '/r/src/b.ts', labels: [] },
  ], number_of_files: 2 });
  assert.deepEqual(mapOxlintOutput('/r', out, [g, warn], []), [
    { guardrail: 'S2-OX-ANY', path: 'src/a.ts', line: 3, subject: 'Unexpected `any`. Specify a different type.', message: 'Unexpected `any`. Specify a different type.' },
    { guardrail: 'S2-OX-DEBUGGER', path: 'src/b.ts', subject: '`debugger` statement is not allowed', message: '`debugger` statement is not allowed' },
  ]);
  const parse = JSON.stringify({ diagnostics: [{ message: 'Unexpected token', severity: 'error', filename: 'src/c.ts', labels: [{ span: { line: 1 } }] }] });
  assert.throws(() => mapOxlintOutput('/r', parse, [g], []), (e) => toolError('S2-ENGINE-FAILED')(e) && /** @type {ToolError} */ (e).message === 'oxlint could not parse src/c.ts: Unexpected token');
  for (const bad of ['{', '[]', '{}', '{"diagnostics":{}}', '{"diagnostics":[{"message":1,"filename":"a.ts"}]}', '{"diagnostics":[{"message":"m","filename":"a.ts","code":3}]}']) {
    assert.throws(() => mapOxlintOutput('/r', bad, [g], []), toolError('S2-ENGINE-FAILED'), bad);
  }
});

test('oxlint: the root config is always given explicitly; a tree is linted in place, files after --', async () => {
  const dir = writeTree(engineTemp(), { '.oxlintrc.json': '{}\n', 'apps/a.ts': 'console.log(1);\n', 'apps/b.md': 'console.log(1)\n', 'libs/c.ts': 'console.log(1);\n' });
  const rec = recordingRun();
  const res = await check.check(engineContext({ root: dir, guardrails: [noConsole], run: rec.run }));
  assert.deepEqual(res, { findings: [{ guardrail: 'S2-OX-NO-CONSOLE', path: 'apps/a.ts', line: 1, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }], version: 'fake-oxlint 0.0.0-fake', unknown: [] });
  const lint = rec.calls.filter((c) => !c.argv.includes('--version'));
  assert.equal(lint.length, 1);
  const argv = lint[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf('--config') + 1], join(dir, '.oxlintrc.json'));
  assert.ok(argv.includes('--no-error-on-unmatched-pattern') && !argv.includes('--threads'));
  assert.ok(argv.indexOf('--') > argv.indexOf('--config'));
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), ['apps/a.ts']);
  assert.equal(lint[0]?.opts.cwd, dir);
});

test('oxlint: the config of the policy, a missing config, and two configs of the default names', async () => {
  const dir = writeTree(engineTemp(), { 'apps/a.ts': 'console.log(1);\n' });
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [guardrail('S2-OX-X', 'oxlint', {})] })), (e) => toolError('S2-ENGINE-FAILED')(e) && /has no options\.rule/.test(/** @type {Error} */ (e).message));
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [noConsole] })), (e) => toolError('S2-ENGINE-MISSING')(e) && /no Oxlint config/.test(/** @type {Error} */ (e).message));
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [noConsole], policy: { engines: { oxlint: { config: 'lint/oxlint.json' } } } })), (e) => toolError('S2-ENGINE-MISSING')(e) && /lint\/oxlint\.json does not exist/.test(/** @type {Error} */ (e).message));
  writeTree(dir, { 'lint/oxlint.json': '{}\n' });
  const rec = recordingRun();
  const res = await check.check(engineContext({ root: dir, guardrails: [noConsole], policy: { engines: { oxlint: { config: 'lint/oxlint.json' } } }, run: rec.run }));
  assert.equal(res.findings.length, 1);
  const argv = rec.calls.find((c) => !c.argv.includes('--version'))?.argv ?? [];
  assert.equal(argv[argv.indexOf('--config') + 1], join(dir, 'lint', 'oxlint.json'));
  writeTree(dir, { '.oxlintrc.json': '{}\n', 'oxlint.config.ts': 'export default {};\n' });
  await assert.rejects(check.check(engineContext({ root: dir, guardrails: [noConsole] })), (e) => toolError('S2-ENGINE-FAILED')(e) && /\.oxlintrc\.json and oxlint\.config\.ts/.test(/** @type {Error} */ (e).message));
});

test('oxlint: each fixture tree is linted at its virtual paths in its own view of the repository, which is removed after', async () => {
  const repo = writeTree(engineTemp(), { '.oxlintrc.json': '{}\n', 'apps/x/keep.ts': 'export {};\n', 'cfg/base.json': '{}\n' });
  const bad = writeTree(engineTemp(), { 'apps/x/a.ts': 'console.log(1);\n', 'notes.md': 'console.log' });
  const good = writeTree(engineTemp(), { 'apps/x/a.ts': 'export const ok = 1;\n' });
  const before = views();
  /** @type {{ cwd: string, argv: string[], entries: Record<string, string> }[]} */
  const seen = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (argv, opts) => {
    if (!argv.includes('--version')) {
      /** @type {Record<string, string>} */
      const entries = {};
      for (const name of readdirSync(opts.cwd)) {
        const full = join(opts.cwd, name);
        entries[name] = lstatSync(full).isSymbolicLink() ? `-> ${readlinkSync(full)}` : 'dir';
      }
      const fixture = join(opts.cwd, 'apps', '__square2_fixture__', 'apps', 'x', 'a.ts');
      entries.fixture = existsSync(fixture) && !lstatSync(fixture).isSymbolicLink() ? readFileSync(fixture, 'utf8') : 'missing';
      seen.push({ cwd: opts.cwd, argv, entries });
    }
    return fakeRun(argv, opts);
  };
  const ctx = engineContext({ root: repo, mode: 'fixture', guardrails: [], run: inner });
  const results = await check.checkMany?.(ctx, [
    { root: bad, guardrails: [noConsole], files: () => fixtureFiles(bad) },
    { root: good, guardrails: [noConsole], files: () => fixtureFiles(good) },
  ]);
  assert.deepEqual(results?.map((r) => r.findings), [
    [{ guardrail: 'S2-OX-NO-CONSOLE', path: 'apps/x/a.ts', line: 1, subject: 'Unexpected console statement.', message: 'Unexpected console statement.' }],
    [],
  ]);
  assert.equal(seen.length, 2, 'one start for each fixture tree');
  for (const s of seen) {
    assert.ok(s.cwd !== repo && !s.cwd.startsWith(`${repo}/`), 'the view lies outside the repository');
    assert.equal(s.argv[s.argv.indexOf('--config') + 1], join(s.cwd, '.oxlintrc.json'));
    assert.deepEqual(s.argv.slice(s.argv.indexOf('--') + 1), ['apps/__square2_fixture__/apps/x/a.ts']);
    assert.ok(s.argv.includes('--threads') && s.argv.includes('--no-error-on-unmatched-pattern'));
    assert.equal(s.entries['.oxlintrc.json'], `-> ${join(repo, '.oxlintrc.json')}`);
    assert.equal(s.entries.cfg, `-> ${join(repo, 'cfg')}`);
    assert.equal(s.entries.apps, 'dir');
  }
  assert.deepEqual(seen.map((s) => s.entries.fixture), ['console.log(1);\n', 'export const ok = 1;\n']);
  assert.deepEqual(readdirSync(repo).sort(), ['.oxlintrc.json', 'apps', 'cfg'], 'nothing is written into the repository');
  assert.deepEqual(readdirSync(join(repo, 'apps')), ['x']);
  assert.deepEqual(views(), before, 'the views are removed');
});

test('oxlint: buildView links every other entry on the way to a fixture file and never the fixture itself', () => {
  const repo = writeTree(engineTemp(), { 'a.ts': 'repo\n', 'src/b.ts': 'b\n', 'src/c/d.ts': 'd\n', 'x.json': '{}\n', '.git/HEAD': 'ref\n' });
  const fixture = writeTree(engineTemp(), { 'f.ts': 'fixture\n' });
  const view = join(engineTemp(), 'view');
  buildView(repo, view, new Map([['src/c/__square2_fixture__/f.ts', join(fixture, 'f.ts')], ['a.ts', join(fixture, 'f.ts')]]));
  const link = (/** @type {string} */ p) => (lstatSync(join(view, p)).isSymbolicLink() ? readlinkSync(join(view, p)) : null);
  assert.deepEqual(readdirSync(view).sort(), ['a.ts', 'src', 'x.json']);
  assert.equal(link('x.json'), join(repo, 'x.json'));
  assert.equal(link('src'), null);
  assert.equal(link('src/b.ts'), join(repo, 'src', 'b.ts'));
  assert.equal(link('src/c'), null);
  assert.equal(link('src/c/d.ts'), join(repo, 'src', 'c', 'd.ts'));
  assert.equal(readFileSync(join(view, 'src/c/__square2_fixture__/f.ts'), 'utf8'), 'fixture\n');
  assert.equal(link('a.ts'), null, 'a fixture at the path of a file of the repository replaces it');
  assert.equal(readFileSync(join(view, 'a.ts'), 'utf8'), 'fixture\n');
  assert.equal(readFileSync(join(repo, 'a.ts'), 'utf8'), 'repo\n');
});

test('oxlint: a fixture file that the config ignores at its virtual path, and two fixture files at one path, are engine errors', async () => {
  const repo = writeTree(engineTemp(), { '.oxlintrc.json': '{}\n' });
  const bad = writeTree(engineTemp(), { 'apps/x/a.ts': 'console.log(1);\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const ignoring = async (argv, opts) => (argv.includes('--version') ? fakeRun(argv, opts) : { code: 0, signal: null, stdout: JSON.stringify({ diagnostics: [], number_of_files: 0 }), stderr: '' });
  const ctx = engineContext({ root: repo, mode: 'fixture', guardrails: [], run: ignoring });
  await assert.rejects(check.checkMany?.(ctx, [{ root: bad, guardrails: [noConsole], files: () => fixtureFiles(bad) }]) ?? Promise.resolve(), (e) => toolError('S2-ENGINE-FAILED')(e) && /linted 0 of the 1 fixture files at apps\/__square2_fixture__\/apps\/x\/a\.ts/.test(/** @type {Error} */ (e).message));
  const one = guardrail('S2-OX-ONE', 'oxlint', { rule: 'no-console' }, { scope: ['src/index.ts'] });
  const two = writeTree(engineTemp(), { 'a.ts': 'console.log(1);\n', 'b.ts': 'console.log(2);\n' });
  const fx = engineContext({ root: repo, mode: 'fixture', guardrails: [], run: fakeRun });
  await assert.rejects(check.checkMany?.(fx, [{ root: two, guardrails: [one], files: () => fixtureFiles(two) }]) ?? Promise.resolve(), (e) => toolError('S2-ENGINE-FAILED')(e) && /the fixture files a\.ts and b\.ts would stand at the same path src\/index\.ts/.test(/** @type {Error} */ (e).message));
});

test('oxlint: a fixture tree that fails ends the call only after the others ended, and the views go after that', async () => {
  const repo = writeTree(engineTemp(), { '.oxlintrc.json': '{}\n' });
  const a = writeTree(engineTemp(), { 'apps/a.ts': 'console.log(1);\n' });
  const b = writeTree(engineTemp(), { 'apps/b.ts': 'console.log(2);\n' });
  const before = views();
  /** @type {boolean[]} */
  const alive = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const slow = async (argv, opts) => {
    if (argv.includes('--version')) return fakeRun(argv, opts);
    if ((argv.at(-1) ?? '').endsWith('/a.ts')) return { code: 2, signal: null, stdout: '', stderr: 'boom' };
    await new Promise((resolve) => setTimeout(resolve, 100));
    alive.push(existsSync(opts.cwd));
    return fakeRun(argv, opts);
  };
  const ctx = engineContext({ root: repo, mode: 'fixture', guardrails: [], run: slow });
  await assert.rejects(check.checkMany?.(ctx, [
    { root: a, guardrails: [noConsole], files: () => fixtureFiles(a) },
    { root: b, guardrails: [noConsole], files: () => fixtureFiles(b) },
  ]) ?? Promise.resolve(), (e) => toolError('S2-ENGINE-FAILED')(e) && /** @type {Error} */ (e).message === 'oxlint exited 2');
  assert.deepEqual(alive, [true], 'the view of the other tree stays while Oxlint runs in it');
  assert.deepEqual(views(), before);
  assert.deepEqual(ctx.notices, ['oxlint: boom']);
});

test('oxlint real tool: path overrides, extends and plugins of the config apply to a tree and to fixture trees outside the repository', { skip: !HAVE_OXLINT && 'set SQUARE2_TOOLS_REPO to a directory with node_modules/oxlint' }, async () => {
  const config = {
    extends: ['./lint/base.json'],
    categories: { correctness: 'off' },
    rules: { 'no-console': 'error', '@typescript-eslint/no-explicit-any': 'error' },
    overrides: [{ files: ['scripts/**'], rules: { 'no-console': 'off' } }],
  };
  const base = { overrides: [{ files: ['apps/**'], rules: { 'no-debugger': 'error' } }] };
  const repo = writeTree(engineTemp(), {
    '.oxlintrc.json': JSON.stringify(config),
    'lint/base.json': JSON.stringify(base),
    'apps/a.ts': 'console.log(1);\ndebugger;\nexport const x: any = 1;\n',
    'scripts/s.ts': 'console.log(2);\ndebugger;\n',
    'apps/nested/.oxlintrc.json': JSON.stringify({ rules: { 'no-console': 'off' } }),
    'apps/nested/n.ts': 'console.log(3);\n',
  });
  const resolveBin = (/** @type {string} */ n, /** @type {string} */ p) => resolveNodeBin(TOOLS, n, p);
  const all = { scope: ['**'] };
  const guardrails = [
    guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }, all),
    guardrail('S2-OX-NO-DEBUGGER', 'oxlint', { rule: 'eslint/no-debugger' }, all),
    guardrail('S2-OX-NO-ANY', 'oxlint', { rule: 'typescript/no-explicit-any' }, all),
  ];
  const tree = await check.check(engineContext({ root: repo, guardrails, run, resolveBin }));
  assert.match(tree.version, /1\.\d+\.\d+/);
  assert.deepEqual(tree.findings.map((f) => [f.guardrail, f.path, f.line]).sort(), [
    ['S2-OX-NO-ANY', 'apps/a.ts', 3],
    ['S2-OX-NO-CONSOLE', 'apps/a.ts', 1],
    ['S2-OX-NO-CONSOLE', 'apps/nested/n.ts', 1],
    ['S2-OX-NO-DEBUGGER', 'apps/a.ts', 2],
  ], 'the override of scripts/** applies; the nested config switches nothing off');
  const apps = guardrail('S2-OX-NO-DEBUGGER', 'oxlint', { rule: 'no-debugger' }, { scope: ['apps/**'] });
  const scripts = guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }, { scope: ['scripts/**'] });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\ndebugger;\n' });
  const before = views();
  const fx = await check.checkMany?.(engineContext({ root: repo, mode: 'fixture', guardrails: [], run, resolveBin }), [
    { root: fixture, guardrails: [apps], files: () => fixtureFiles(fixture) },
    { root: fixture, guardrails: [scripts], files: () => fixtureFiles(fixture) },
  ]);
  assert.deepEqual(fx?.map((r) => r.findings.map((f) => [f.guardrail, f.path, f.line])), [[['S2-OX-NO-DEBUGGER', 'x.ts', 2]], []], 'the overrides of the config and of its extends apply at the virtual paths');
  assert.deepEqual(views(), before);
  const broken = writeTree(engineTemp(), { 'x.ts': 'const = ;\n' });
  await assert.rejects(check.checkMany?.(engineContext({ root: repo, mode: 'fixture', guardrails: [], run, resolveBin }), [{ root: broken, guardrails: [apps], files: () => fixtureFiles(broken) }]) ?? Promise.resolve(), (e) => toolError('S2-ENGINE-FAILED')(e) && /^oxlint could not parse x\.ts: /.test(/** @type {Error} */ (e).message));
});

test('oxlint real tool: a JavaScript config that extends a package applies in the view', { skip: !HAVE_OXLINT && 'set SQUARE2_TOOLS_REPO to a directory with node_modules/oxlint' }, async () => {
  const repo = writeTree(engineTemp(), {
    'package.json': '{ "name": "r", "type": "module" }\n',
    'node_modules/preset/package.json': '{ "name": "preset", "type": "module", "exports": "./index.js" }\n',
    'node_modules/preset/index.js': "export default { rules: { 'no-console': 'error' }, overrides: [{ files: ['scripts/**'], rules: { 'no-console': 'off' } }] };\n",
    'oxlint.config.mjs': "import preset from 'preset';\nexport default { extends: [preset], categories: { correctness: 'off' } };\n",
  });
  const resolveBin = (/** @type {string} */ n, /** @type {string} */ p) => resolveNodeBin(TOOLS, n, p);
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  const policy = { engines: { oxlint: { config: 'oxlint.config.mjs' } } };
  const g = (/** @type {string[]} */ scope) => guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }, { scope });
  const fx = await check.checkMany?.(engineContext({ root: repo, mode: 'fixture', guardrails: [], policy, run, resolveBin }), [
    { root: fixture, guardrails: [g(['src/**'])], files: () => fixtureFiles(fixture) },
    { root: fixture, guardrails: [g(['scripts/**'])], files: () => fixtureFiles(fixture) },
  ]);
  assert.deepEqual(fx?.map((r) => r.findings.length), [1, 0]);
});
