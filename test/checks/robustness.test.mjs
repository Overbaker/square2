import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { fixtureFiles, globRoots, walkFiles } from '../../src/checks/engine-util.mjs';
import { CHECKS } from '../../src/checks/index.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { cannedRun, fakeRun, recordingRun, resultRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OWN_TYPESCRIPT = join(REPO, 'node_modules', 'typescript');
const UNREADABLE = 'the TypeScript lexer of suppressions printed unreadable output';

/**
 * @param {string} code
 * @returns {(e: unknown) => boolean}
 */
const toolError = (code) => (e) => e instanceof ToolError && e.code === code;

/**
 * Run `fn` with environment variables set, then restore them.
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

test('globRoots: a root ends before the first segment that is a pattern', () => {
  assert.deepEqual(globRoots(['{apps,packages}/**']), ['.']);
  assert.deepEqual(globRoots(['apps/[a-z]/**']), ['apps']);
  assert.deepEqual(globRoots(['apps/[[]legacy]/**']), ['apps']);
  assert.deepEqual(globRoots(['apps/{web,api}/src/**', 'libs/x[0-9]/**']), ['apps', 'libs']);
  assert.deepEqual(globRoots(['apps/web/src/**']), ['apps/web/src']);
});

test('depcruise: a scope that starts with braces or a class still finds its finding', async () => {
  const dir = writeTree(engineTemp(), { '.dependency-cruiser.json': '{ "forbidden": [] }\n', 'apps/a.ts': "import pg from 'pg';\n", 'apps/b/x.ts': "import pg from 'pg';\n" });
  const braces = await CHECKS.depcruise.check(engineContext({ root: dir, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['{apps,packages}/**'] })] }));
  assert.deepEqual(braces.findings.map((f) => f.path).sort(), ['apps/a.ts', 'apps/b/x.ts']);
  const cls = await CHECKS.depcruise.check(engineContext({ root: dir, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['apps/[a-z]/**'] })] }));
  assert.deepEqual(cls.findings.map((f) => f.path), ['apps/b/x.ts']);
});

test('eslint: a fixture of a guardrail whose scope starts with braces or a class is linted inside the scope', async () => {
  const repo = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n' });
  const fixture = writeTree(engineTemp(), { 'x.ts': 'console.log(1);\n' });
  for (const scope of [['{apps,packages}/**'], ['apps/[a-z]/**'], ['{apps,libs}/*/src/**']]) {
    const g = guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope });
    const res = await CHECKS.eslint.check(engineContext({ root: fixture, repoRoot: repo, mode: 'fixture', guardrails: [g], run: fakeRun }));
    assert.deepEqual(res.findings.map((f) => [f.path, f.line]), [['x.ts', 1]], JSON.stringify(scope));
  }
});

test('suppressions: more than 64 KiB of paths with multi-byte names reach the lexer intact', async () => {
  /** @type {Record<string, string>} */
  const files = {};
  for (let i = 0; i < 1200; i++) files[`apps/${'文件名称'.repeat(5)}-ü-${String(i).padStart(4, '0')}.ts`] = '// @ts-ignore\nexport {};\n';
  const root = writeTree(engineTemp(), files);
  const rec = recordingRun(run);
  const res = await CHECKS.suppressions.check(engineContext({ root, repoRoot: REPO, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run: rec.run }));
  assert.ok(Buffer.byteLength(rec.calls[0].opts.input ?? '') > 64 * 1024);
  assert.equal(rec.calls.length, 1);
  assert.deepEqual(res.findings.map((f) => f.path).sort(), Object.keys(files).sort());
  assert.ok(res.findings.every((f) => f.subject === '@ts-ignore' && f.line === 1));
});

test('suppressions: lexer output of the wrong shape is S2-ENGINE-FAILED and never lexed inside the tool', async () => {
  const root = writeTree(engineTemp(), { 'apps/a.ts': '// @ts-ignore\nexport {};\n' });
  const outputs = [
    '{"typescript":"5","files":[42]}',
    '{"typescript":"5","files":[[null]]}',
    '{"typescript":"5","files":[null]}',
    '{"typescript":"5","files":[[{"subject":{"x":1},"line":1,"hasReason":false}]]}',
    '{"typescript":"5","files":[[{"subject":"","line":1,"hasReason":false}]]}',
    '{"typescript":"5","files":[[{"subject":"@ts-ignore","line":0,"hasReason":false}]]}',
    '{"typescript":"5","files":[[{"subject":"@ts-ignore","line":1.5,"hasReason":false}]]}',
    '{"typescript":"5","files":[[{"subject":"@ts-ignore","line":1,"hasReason":"no"}]]}',
    '{"typescript":5,"files":[[]]}',
    '{"typescript":"5","files":[]}',
    '[]',
  ];
  for (const stdout of outputs) {
    const ctx = engineContext({ root, repoRoot: REPO, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run: resultRun(stdout) });
    await assert.rejects(CHECKS.suppressions.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && (e.message === UNREADABLE || /lexer of suppressions failed/.test(e.message)), stdout);
  }
  const ok = engineContext({ root, repoRoot: REPO, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run: resultRun('noise\n{"typescript":"5","files":[[{"subject":"@ts-ignore","line":1,"hasReason":false}]]}\ngoodbye', 1) });
  assert.deepEqual((await CHECKS.suppressions.check(ok)).findings.map((f) => f.subject), ['@ts-ignore']);
});

test('suppressions: a file that the lexer cannot read is named with the reason', async () => {
  const root = writeTree(engineTemp(), { 'apps/a.ts': 'export {};\n' });
  const g = guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] });
  const ctx = engineContext({ root, repoRoot: REPO, guardrails: [g], run });
  ctx.files = async () => ['apps/a.ts', 'apps/gone.ts'];
  await assert.rejects(CHECKS.suppressions.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message === 'the TypeScript lexer of suppressions cannot read apps/gone.ts: ENOENT' && !/node:/.test(e.line));
  const py = engineContext({ root, repoRoot: REPO, guardrails: [g], run });
  py.files = async () => ['apps/gone.py'];
  await assert.rejects(CHECKS.suppressions.check(py), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message === 'cannot read apps/gone.py: ENOENT');
});

const TREE = {
  'eslint.config.mjs': 'export default [];\n',
  '.oxlintrc.json': '{}\n',
  '.dependency-cruiser.json': '{ "forbidden": [] }\n',
  'src/a.ts': "import pg from 'pg';\nconsole.log(pg);\n// @ts-ignore\nexport const token = 'MARK';\n",
  'python/a.py': 'import requests  # noqa\n',
};

/** @type {Record<string, import('../../src/model/guardrails.mjs').Guardrail>} */
const ONE = {
  command: guardrail('S2-CMD-ONE', 'command', { argv: ['node', '-e', 'console.log(JSON.stringify({ path: require("node:path").join(process.env.SQUARE2_ROOT, "src/a.ts"), subject: "x" }))'] }),
  depcruise: guardrail('S2-DEP-NO-VENDOR', 'depcruise'),
  eslint: guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }),
  oxlint: guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }),
  pattern: guardrail('S2-PAT-MARK', 'pattern', { pattern: 'MARK' }),
  ruff: guardrail('S2-PY-ONE', 'ruff', { select: 'TID251' }),
  suppressions: guardrail('S2-SUP-ONE', 'suppressions'),
};

for (const name of Object.keys(ONE)) {
  test(`${name}: a relative root and '.' give the findings of the absolute root`, async () => {
    const parent = engineTemp('square2-relative-');
    const abs = join(parent, 'sub');
    writeTree(abs, TREE);
    const here = process.cwd();
    await withEnv({ SQUARE2_TYPESCRIPT: OWN_TYPESCRIPT }, async () => {
      const expected = await CHECKS[name].check(engineContext({ root: abs, guardrails: [ONE[name]] }));
      assert.ok(expected.findings.length > 0);
      try {
        process.chdir(parent);
        const sub = await CHECKS[name].check(engineContext({ root: 'sub', guardrails: [ONE[name]] }));
        assert.deepEqual(sub, expected);
        process.chdir(abs);
        const dot = await CHECKS[name].check(engineContext({ root: '.', guardrails: [ONE[name]] }));
        assert.deepEqual(dot, expected);
        if (CHECKS[name].checkMany) {
          const many = await CHECKS[name].checkMany?.(engineContext({ root: '.', mode: 'fixture', guardrails: [] }), [{ root: '.', guardrails: [ONE[name]], files: () => fixtureFiles('.') }]);
          assert.deepEqual(many?.[0].findings.map((f) => f.path), expected.findings.map((f) => f.path));
        }
      } finally {
        process.chdir(here);
      }
    });
  });
}

test('depcruise: the configuration reader gets -- before its absolute arguments; a name that starts with - is read', async () => {
  const dir = writeTree(engineTemp(), { '-depcruise.cjs': "module.exports = { forbidden: [{ name: 'no-vendor', from: {}, to: { path: '^pg$' } }] };\n", 'src/a.ts': "import pg from 'pg';\n" });
  const rec = recordingRun();
  const res = await CHECKS.depcruise.check(engineContext({ root: dir, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })], policy: { engines: { depcruise: { config: '-depcruise.cjs' } } }, run: rec.run }));
  assert.deepEqual(res.findings.map((f) => f.subject), ['pg']);
  const reader = rec.calls.find((c) => c.argv.includes('--eval'));
  assert.ok(reader);
  const args = reader.argv.slice(reader.argv.indexOf('--') + 1);
  assert.equal(args.length, 2);
  assert.match(args[0], /^square2-result-[0-9a-f]{32}:$/);
  assert.equal(args[1], join(dir, '-depcruise.cjs'));
});

test('depcruise: a reader result is used only after exit 0 and as one JSON object of the expected shape', async () => {
  const g = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
  const configs = {
    'exits with 1': 'process.stdout.write(JSON.stringify({ tsConfig: null, forbidden: [] }) + "\\n"); process.exit(1);\n',
    'prints a list': 'process.stdout.write(process.argv[1] + "[]\\n"); process.exit(0);\n',
    'prints a wrong shape': 'process.stdout.write(process.argv[1] + JSON.stringify({ tsConfig: null, forbidden: 3 }) + "\\n"); process.exit(0);\n',
    'prints no result': 'process.stdout.write(JSON.stringify({ tsConfig: null, forbidden: [] }) + "\\n"); process.exit(0);\n',
  };
  for (const [why, text] of Object.entries(configs)) {
    const dir = writeTree(engineTemp(), { '.dependency-cruiser.cjs': text, 'src/a.ts': "import pg from 'pg';\n" });
    const reason = { 'exits with 1': 'reader failed: it exited 1', 'prints a list': 'reader printed unreadable output', 'prints a wrong shape': 'reader printed unreadable output', 'prints no result': 'reader printed no result' }[why] ?? '';
    await assert.rejects(CHECKS.depcruise.check(engineContext({ root: dir, guardrails: [g] })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message.endsWith(`.dependency-cruiser.cjs: the dependency-cruiser configuration ${reason}`), why);
  }
  const noisy = writeTree(engineTemp(), { '.dependency-cruiser.cjs': "console.log('loading the config');\nmodule.exports = { forbidden: [] };\n", 'src/a.ts': "import pg from 'pg';\n" });
  assert.equal((await CHECKS.depcruise.check(engineContext({ root: noisy, guardrails: [g] }))).findings.length, 1, 'a configuration may print while it loads');
});

for (const name of ['depcruise', 'eslint', 'oxlint', 'ruff']) {
  test(`${name}: tool output that is JSON of the wrong shape is S2-ENGINE-FAILED in check and checkMany`, async () => {
    const root = writeTree(engineTemp(), TREE);
    for (const stdout of ['{}', 'null', '123', '"oops"', '{"summary":{}}', '{"summary":{"violations":{}}}']) {
      if (name !== 'depcruise' && stdout.startsWith('{"summary')) continue;
      const ctx = engineContext({ root, guardrails: [ONE[name]], run: cannedRun({ stdout }) });
      await assert.rejects(CHECKS[name].check(ctx), toolError('S2-ENGINE-FAILED'), `${name} check ${stdout}`);
      const many = CHECKS[name].checkMany;
      assert.ok(many);
      await assert.rejects(many(engineContext({ root, mode: 'fixture', guardrails: [], run: cannedRun({ stdout }) }), [{ root, guardrails: [ONE[name]], files: async () => walkFiles(root) }]), toolError('S2-ENGINE-FAILED'), `${name} checkMany ${stdout}`);
    }
  });
}

test('depcruise: specifier matching needs the modules of the output', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.json': '{ "forbidden": [{ "name": "no-vendor", "to": { "path": "^pg$" } }] }\n', 'src/a.ts': "import pg from 'pg';\n" });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', { match_specifier: true })], run: cannedRun({ stdout: '{"summary":{"violations":[]}}' }) });
  await assert.rejects(CHECKS.depcruise.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /no list of modules/.test(e.message));
});

/** @type {import('../../src/base/process.mjs').Run} */
const stopped = async () => ({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' });

for (const name of ['command', 'depcruise', 'eslint', 'oxlint', 'ruff', 'suppressions']) {
  test(`${name}: a program stopped by a signal is S2-ENGINE-FAILED, not S2-ENGINE-MISSING`, async () => {
    const root = writeTree(engineTemp(), TREE);
    const ctx = engineContext({ root, repoRoot: name === 'suppressions' ? REPO : root, guardrails: [ONE[name]], run: stopped });
    await assert.rejects(CHECKS[name].check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /was stopped by SIGTERM$/.test(e.message));
  });
}

test('a stop names the program that was stopped: the lexer of suppressions, the configuration reader, the command of a guardrail', async () => {
  const root = writeTree(engineTemp(), { ...TREE, '.dependency-cruiser.cjs': 'module.exports = { forbidden: [] };\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const stopNode = async (argv, opts) => (argv[0] === process.execPath ? { code: null, signal: 'SIGTERM', stdout: '', stderr: '' } : fakeRun(argv, opts));
  await assert.rejects(CHECKS.suppressions.check(engineContext({ root, repoRoot: REPO, guardrails: [ONE.suppressions], run: stopNode })), (e) => e instanceof ToolError && e.message === 'the TypeScript lexer of suppressions was stopped by SIGTERM');
  await assert.rejects(CHECKS.depcruise.check(engineContext({ root, guardrails: [ONE.depcruise], policy: { engines: { depcruise: { config: '.dependency-cruiser.cjs' } } }, run: stopNode })), (e) => e instanceof ToolError && e.message === 'the dependency-cruiser configuration reader was stopped by SIGTERM');
  await assert.rejects(CHECKS.command.check(engineContext({ root, guardrails: [ONE.command], run: stopNode })), (e) => e instanceof ToolError && e.message.startsWith('the command of guardrail S2-CMD-ONE (') && /was stopped by SIGTERM/.test(e.message));
});

test('command: a missing program names check.options.argv of the guardrail in .square2/guardrails.json', async () => {
  const root = engineTemp();
  const ctx = engineContext({ root, guardrails: [guardrail('S2-CMD-X', 'command', { argv: ['square2-no-such-tool-xyz'] })], run });
  await assert.rejects(CHECKS.command.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && e.instead === 'install square2-no-such-tool-xyz or fix check.options.argv of guardrail S2-CMD-X in .square2/guardrails.json');
});

test('suppressions checkMany: one start of the lexer for all targets; results equal separate calls', async () => {
  const targets = [
    writeTree(engineTemp(), { 'apps/a.ts': '// @ts-ignore\nexport {};\n', 'python/m.py': 'x = 1  # noqa\n' }),
    writeTree(engineTemp(), { 'apps/b.ts': 'export {};\n' }),
    writeTree(engineTemp(), { 'python/n.py': 'x = 1  # type: ignore\n' }),
  ];
  const g = [guardrail('S2-SUP-A', 'suppressions', {}, { scope: ['apps/**', 'python/**'] }), guardrail('S2-SUP-B', 'suppressions', {}, { scope: ['apps/**'], require_reason: true }), guardrail('S2-SUP-C', 'suppressions', {}, { scope: ['python/**'] })];
  const rec = recordingRun(run);
  const many = await CHECKS.suppressions.checkMany?.(engineContext({ root: REPO, mode: 'fixture', guardrails: [], run: rec.run }), targets.map((root, i) => ({ root, guardrails: [g[i]], files: () => fixtureFiles(root) })));
  assert.equal(rec.calls.length, 1);
  const separate = [];
  for (const [i, root] of targets.entries()) separate.push(await CHECKS.suppressions.check(engineContext({ root, repoRoot: REPO, mode: 'fixture', guardrails: [g[i]], run })));
  assert.deepEqual(many, separate);
  assert.deepEqual(separate.map((r) => [r.findings.length, r.version]), [[2, `typescript ${ts.version}`], [0, `typescript ${ts.version}`], [1, 'builtin']]);
});

test('depcruise checkMany: one read of the configuration for all targets; results equal separate calls', async () => {
  const repo = writeTree(engineTemp(), { '.dependency-cruiser.cjs': "module.exports = { forbidden: [{ name: 'no-vendor', to: { path: '^pg$' } }] };\n" });
  const targets = [
    writeTree(engineTemp(), { 'src/a.ts': "import pg from 'pg';\n" }),
    writeTree(engineTemp(), { 'src/b.ts': "import ws from 'ws';\nimport o from 'other';\n" }),
    writeTree(engineTemp(), { 'lib/c.ts': "import pg from 'pg';\n" }),
  ];
  const g = [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] }), guardrail('S2-DEP-OTHER-RULE', 'depcruise', {}, { scope: ['src/**'] }), guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })];
  const rec = recordingRun();
  const many = await CHECKS.depcruise.checkMany?.(engineContext({ root: repo, mode: 'fixture', guardrails: [], run: rec.run }), targets.map((root, i) => ({ root, guardrails: [g[i]], files: () => fixtureFiles(root) })));
  assert.equal(rec.calls.filter((c) => c.argv.includes('--eval')).length, 1);
  const separate = [];
  for (const [i, root] of targets.entries()) separate.push(await CHECKS.depcruise.check(engineContext({ root, repoRoot: repo, mode: 'fixture', guardrails: [g[i]] })));
  assert.deepEqual(many, separate);
  assert.deepEqual(separate.map((r) => r.findings.map((f) => `${f.guardrail} ${f.path} ${f.subject}`)), [['S2-DEP-NO-VENDOR src/a.ts pg'], ['S2-DEP-OTHER-RULE src/b.ts other'], []]);
});

test("suppressions: the repository's own typescript wins over the test override (stand-in package with its own version)", async () => {
  const repo = writeTree(engineTemp(), {
    'package.json': '{}',
    'node_modules/typescript/package.json': '{ "name": "typescript", "version": "0.0.0-stand-in", "main": "index.js" }',
    'node_modules/typescript/index.js': `const real = require(${JSON.stringify(join(OWN_TYPESCRIPT, 'lib', 'typescript.js'))});\nmodule.exports = { ...real, version: '0.0.0-stand-in' };\n`,
    'apps/a.ts': '// @ts-ignore\nexport {};\n',
  });
  mkdirSync(join(repo, 'python'), { recursive: true });
  const res = await withEnv({ SQUARE2_TYPESCRIPT: OWN_TYPESCRIPT }, () => CHECKS.suppressions.check(engineContext({ root: repo, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run })));
  assert.equal(res.version, 'typescript 0.0.0-stand-in');
  assert.deepEqual(res.findings.map((f) => f.subject), ['@ts-ignore']);
});
