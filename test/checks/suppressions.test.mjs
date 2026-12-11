import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { check, directives, hasReasonText, pyComments, scanSuppressions, tsComments, typescriptDirs } from '../../src/checks/engines/suppressions.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OWN_TYPESCRIPT = join(REPO, 'node_modules', 'typescript');
const TSC = join(OWN_TYPESCRIPT, 'bin', 'tsc');
const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const RUFF = TOOLS && join(TOOLS, 'python', '.venv', 'bin', 'ruff');
const HAVE_RUFF = Boolean(RUFF) && existsSync(RUFF);

/** @param {string} p @param {string} src */
const scan = (p, src) => scanSuppressions(p, src, ts);

test('suppressions: text inside string literals is not reported', () => {
  const src = [
    'const a = "// eslint-disable";',
    "const b = '/* @ts-ignore */';",
    'const c = `// eslint-disable ${"// @ts-nocheck"} /* eslint-disable */`;',
    'const d = /\\/\\/ eslint-disable/g;',
    'const e = x / 2; // real comment',
  ].join('\n');
  assert.deepEqual(scan('a.ts', src), []);
  assert.deepEqual(tsComments(ts, 'a.ts', src).comments.map((c) => c.text.trim()), ['real comment']);
});

test('suppressions: nested template expressions and braces', () => {
  const src = 'const t = `a ${ {k: `inner ${1}`}.k } b`; // eslint-disable-line no-undef\n';
  assert.deepEqual(scan('a.ts', src), [{ subject: 'eslint-disable-line no-undef', line: 1, hasReason: false }]);
});

test('suppressions: every eslint-disable and @ts form', () => {
  const src = [
    '/* eslint-disable */',
    '/* eslint-disable no-alert, no-console */',
    '// eslint-disable-next-line no-console',
    'x(); // eslint-disable-line',
    '// @ts-expect-error',
    '// @ts-ignore',
    '// @ts-nocheck (after code: tsc ignores it)',
    '/**',
    ' * eslint-disable inside a doc block line is still a block-comment directive only at the start',
    ' */',
    '// TODO eslint-disable later',
  ].join('\n');
  assert.deepEqual(scan('a.mjs', src).map((s) => [s.line, s.subject]), [
    [1, 'eslint-disable'],
    [2, 'eslint-disable no-alert,no-console'],
    [3, 'eslint-disable-next-line no-console'],
    [4, 'eslint-disable-line'],
    [5, '@ts-expect-error'],
    [6, '@ts-ignore'],
  ]);
});

test('suppressions: every oxlint-disable form, which Oxlint honours as it does those of ESLint', () => {
  const src = [
    '/* oxlint-disable */',
    '/* oxlint-disable no-alert, typescript/no-explicit-any */',
    '// oxlint-disable-next-line no-console -- startup banner',
    'x(); // oxlint-disable-line',
    'const s = "// oxlint-disable";',
    '// TODO oxlint-disable later',
    '// oxlint-disabled is no directive',
    '// oxlint-enable',
  ].join('\n');
  assert.deepEqual(scan('a.ts', src).map((s) => [s.line, s.subject, s.hasReason]), [
    [1, 'oxlint-disable', false],
    [2, 'oxlint-disable no-alert,typescript/no-explicit-any', false],
    [3, 'oxlint-disable-next-line no-console', true],
    [4, 'oxlint-disable-line', false],
  ]);
  assert.deepEqual(directives(' oxlint-disable-next-line a, b: why', 'js'), [{ name: 'oxlint-disable-next-line', codes: ['a', 'b'], rest: ': why' }]);
});

test('suppressions: python comments, strings and docstrings', () => {
  const src = [
    '"""Docstring with # noqa"""',
    "s = '# noqa'  # noqa: E501",
    "r = r'\\d+'  # type: ignore[attr-defined]",
    "f = f\"{x!r} # noqa\"",
    "'''",
    '# ruff: noqa inside a string',
    "'''",
    '# ruff: noqa: F401',
    'x = 1  # type: ignore  # noqa: E722',
  ].join('\n');
  assert.deepEqual(scan('m.py', src).map((s) => [s.line, s.subject]), [
    [2, 'noqa E501'],
    [3, 'type: ignore attr-defined'],
    [8, 'ruff: noqa F401'],
    [9, 'noqa E722'],
    [9, 'type: ignore'],
  ]);
  assert.equal(pyComments(src).length, 4);
});

test('suppressions: reason text forms (require_reason)', () => {
  const cases = [
    ['x = 1  # noqa: BLE001 - boundary catch logs and re-raises', true],
    ['x = 1  # noqa: BLE001 -- why', true],
    ['x = 1  # noqa: BLE001: why', true],
    ['x = 1  # noqa: BLE001 because the API is untyped', true],
    ['x = 1  # noqa: BLE001', false],
    ['x = 1  # noqa', false],
    ['x = 1  # noqa: BLE001 -', false],
  ];
  for (const [line, expected] of cases) assert.equal(scan('m.py', String(line))[0].hasReason, expected, String(line));
  assert.equal(scan('a.ts', '// eslint-disable-next-line no-console -- startup banner')[0].hasReason, true);
  assert.equal(scan('a.ts', '// eslint-disable-next-line no-console, no-alert')[0].hasReason, false);
  assert.equal(scan('a.ts', '// @ts-expect-error: upstream types are wrong')[0].hasReason, true);
  assert.equal(scan('a.ts', '// @ts-expect-error upstream types are wrong')[0].hasReason, false);
  assert.equal(scan('a.ts', '/* eslint-disable no-console -- legacy file */')[0].hasReason, true);
  assert.equal(scan('a.ts', '// reason: generated code\n// @ts-nocheck\nexport {};\n')[0].hasReason, true);
  assert.equal(scan('m.py', '# reason: vendored\nx = 1  # type: ignore')[0].hasReason, true);
  assert.equal(scan('m.py', '# reason: vendored\n\nx = 1  # type: ignore')[0].hasReason, false);
  assert.equal(hasReasonText(' because  '), false);
  assert.deepEqual(directives(' eslint-disable-next-line a, b: why', 'js'), [{ name: 'eslint-disable-next-line', codes: ['a', 'b'], rest: ': why' }]);
});

test('suppressions: other file types are ignored', () => {
  assert.deepEqual(scan('README.md', '// eslint-disable'), []);
});

test('suppressions: a script file without a TypeScript API is S2-ENGINE-MISSING', () => {
  assert.throws(() => scanSuppressions('a.ts', '// @ts-ignore', null), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && e.line === "[S2-ENGINE-MISSING] suppressions needs typescript — Instead: add typescript to the repo's devDependencies");
});

const TS_CASES = [
  '// @ts-ignore', '/// @ts-ignore', '//// @ts-ignore', '//@ts-ignore', '// @ts-ignore: reason', '/* @ts-ignore */', '/** @ts-ignore */',
  '/*\n * @ts-ignore\n */', '/*\n@ts-ignore */', '/**\n * text\n @ts-ignore */', '// text @ts-ignore', '/* text @ts-ignore */', '// @ts-ignored',
  '// @ts-expect-error', '/// @ts-expect-error', '/** @ts-expect-error */', '/*\n * @ts-expect-error */',
];
const NOCHECK_CASES = [
  '// @ts-nocheck\n', '/// @ts-nocheck\n', '/* @ts-nocheck */\n', '/** @ts-nocheck */\n', 'const pre = 1;\n// @ts-nocheck\n', '// text @ts-nocheck\n', '//@ts-nocheck\n', '//// @ts-nocheck\n',
];

test('suppressions: TS directives agree with the installed tsc', { skip: !existsSync(TSC) && 'typescript not installed' }, () => {
  const dir = engineTemp('square2-tsc-');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "noEmit": true, "target": "es2022", "module": "esnext", "skipLibCheck": true, "types": [] }, "include": ["src/*.ts"] }');
  /** @type {Map<string, string>} */
  const sources = new Map();
  TS_CASES.forEach((c, i) => sources.set(`c${i}.ts`, `${c}\nconst x${i}: number = "s";\nexport {};\n`));
  NOCHECK_CASES.forEach((c, i) => sources.set(`n${i}.ts`, `${c}const n${i}: number = "s";\nexport {};\n`));
  for (const [f, text] of sources) writeFileSync(join(dir, 'src', f), text);
  const res = spawnSync(process.execPath, [TSC, '-p', dir], { encoding: 'utf8' });
  const withErrors = new Set([...res.stdout.matchAll(/src\/([a-z0-9]+\.ts)/g)].map((m) => m[1]));
  for (const [f, text] of sources) {
    const honoured = !withErrors.has(f);
    const reported = scan(f, text).some((s) => s.subject.startsWith('@ts-'));
    assert.equal(reported, honoured, `${f}: ${JSON.stringify(text.split('\n')[0])} tsc honours=${honoured}`);
  }
  assert.ok(readdirSync(join(dir, 'src')).length === sources.size);
});

test('suppressions: division and regex by previous token, JSX closers, string line continuations', () => {
  const cases = /** @type {[string, string[]][]} */ ([
    ['let i = 0; i++ / 2; // eslint-disable-line no-a', ['eslint-disable-line no-a']],
    ['const r = (a) / 2 // eslint-disable-line no-b', ['eslint-disable-line no-b']],
    ['const r = arr[0] / 2; // eslint-disable-line no-c', ['eslint-disable-line no-c']],
    ['const r = x / y / z; // eslint-disable-line no-d', ['eslint-disable-line no-d']],
    ['const o = {}/2; // eslint-disable-line no-e', ['eslint-disable-line no-e']],
    ['const g = f<T>(a) / 2; // eslint-disable-line no-f', ['eslint-disable-line no-f']],
    ['const j = <a href="x">link</a>; // eslint-disable-line no-g', ['eslint-disable-line no-g']],
    ['const k = 3 / 4 / 5; // @ts-ignore', ['@ts-ignore']],
    ['const re = /\\/\\/ eslint-disable/; // eslint-disable-line no-h', ['eslint-disable-line no-h']],
    ['if (x) /\\/\\/ eslint-disable-line/.test(s);', []],
  ]);
  for (const [src, expected] of cases) assert.deepEqual(scan('a.tsx', src).map((s) => s.subject), expected, src);
  const cont = 'const s = "a\\\nb";\n// eslint-disable-next-line no-x\n';
  assert.equal(scan('a.ts', cont)[0].line, 3);
  assert.deepEqual(scan('m.py', 'x = 1  # noqa : E501, F401 - long line\n'), [{ subject: 'noqa E501,F401', line: 1, hasReason: true }]);
  assert.deepEqual(scan('m.py', 'x = 1  # noqa :E501\n'), [{ subject: 'noqa E501', line: 1, hasReason: false }]);
});

const LEXING_CASES = [
  ['arrow regex with a backtick', 'const f = (a: string) => /`/.test(a); // @ts-ignore'],
  ['regex after if header', 'declare const s: string;\nif (s) /\\/\\/ x/.test(s); // @ts-ignore'],
  ['regex after while header', 'declare let s: string;\nwhile (s) /a/.exec(s); // @ts-ignore'],
  ['regex after block', '{ }\n/ab/.test("x"); // @ts-ignore'],
  ['export default regex', 'export default /`/; // @ts-ignore'],
  ['division after call', 'declare function g(): number;\nconst d = g() / 2 / 3; // @ts-ignore'],
  ['template with nested template', 'const t = `a ${`b ${1}`} c`; // @ts-ignore'],
  ['comment marker in a string', 'const s = "// @ts-ignore";'],
  ['comment marker in a template', 'const s = `/* @ts-ignore */`;'],
  ['comment marker in a regex', 'const r = /\\/\\/ @ts-ignore/;'],
];
const JSX_CASES = [
  ['JSX apostrophe', "declare const React: any;\nconst j = <p>don't // @ts-ignore</p>;"],
  ['JSX text marker then real comment', "declare const React: any;\nconst j = <p>it's /* x */</p>; // @ts-ignore"],
];

test('suppressions: TS directives after tricky lexing contexts agree with tsc', { skip: !existsSync(TSC) && 'typescript not installed' }, () => {
  const dir = engineTemp('square2-lex-');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "noEmit": true, "target": "es2022", "module": "esnext", "jsx": "preserve", "skipLibCheck": true, "types": [] }, "include": ["src/*"] }');
  /** @type {[string, string, string][]} */
  const files = [];
  LEXING_CASES.forEach(([name, src], i) => files.push([name, `l${i}.ts`, `${src}\nconst bad${i}: number = "s";\nexport {};\n`]));
  JSX_CASES.forEach(([name, src], i) => files.push([name, `j${i}.tsx`, `${src}\nconst bad${i}: number = "s";\nexport {};\n`]));
  for (const [, f, text] of files) writeFileSync(join(dir, 'src', f), text);
  const res = spawnSync(process.execPath, [TSC, '-p', dir], { encoding: 'utf8' });
  /** @type {Map<string, Set<number>>} */
  const errorLines = new Map();
  for (const m of res.stdout.matchAll(/src\/([a-z0-9]+\.tsx?)\((\d+),\d+\): error TS2322/g)) {
    const set = errorLines.get(m[1]) ?? new Set();
    set.add(Number(m[2]));
    errorLines.set(m[1], set);
  }
  for (const [name, f, text] of files) {
    const badLine = text.split('\n').findIndex((l) => l.startsWith('const bad')) + 1;
    const honoured = !(errorLines.get(f) ?? new Set()).has(badLine);
    const reported = scan(f, text).some((s) => s.subject === '@ts-ignore' && s.line === badLine - 1);
    assert.equal(reported, honoured, `${name}: tsc honours=${honoured}`);
  }
});

test('suppressions: every directive in a comment is reported; eslint codes stop at @ts-', () => {
  const src = ['/*', ' eslint-disable no-console', ' @ts-ignore */', 'const x: number = 1;', '/* eslint-disable-line a -- why */ export {};'].join('\n');
  assert.deepEqual(scan('a.ts', src).map((s) => [s.line, s.subject, s.hasReason]), [
    [1, 'eslint-disable no-console', false],
    [3, '@ts-ignore', false],
    [5, 'eslint-disable-line a', true],
  ]);
});

const L = 'a'.repeat(30);
const PY_CORPUS = /** @type {[string, string, number[]][]} */ ([
  ['p01', `x = "${L}"  # noqa: E501\n`, []],
  ['p02', `x = "${L} # noqa: E501"\n`, [1]],
  ['p03', `"""${L} # noqa"""\n`, [1]],
  ['p04', `x = r'\\\\'  # ${L}\ny = "${L}"  # noqa\n`, [1]],
  ['p05', `# flake8: noqa\nx = "${L}"\n`, []],
  ['p06', `# ruff: noqa\nx = "${L}"\n`, []],
  ['p07', `# ruff: noqa: E501\nx = "${L}"\n`, []],
  ['p08', `s = r"""a\\\nb ${L}\n"""\ny = "${L}"  # noqa: E501\n`, [2]],
  ['p09', `x = 'a' \\\n    "${L}"  # noqa: E501\n`, []],
  ['p10', `x = "${L}"  # noqa : E501\n`, []],
  ['p11', `x = f"{1!r} ${L} # noqa"\n`, [1]],
  ['p12', `x = "${L}"  #noqa\n`, []],
  ['p13', `x = "${L}"  # NOQA\n`, []],
  ['p14', `x = "${L}"  # type: ignore\n`, [1]],
  ['p15', `x = "${L}"  # some text # noqa: E501\n`, []],
  ['p16', `def f():\n    """Doc \\\n    # noqa ${L}\n    """\n    return "${L}"  # noqa: E501\n`, [3]],
  ['p17', `x = '${L}'  # flake8: noqa\n`, [1]],
]);

/**
 * Long lines (> 20 characters) that the scanner says are not suppressed for E501.
 * @param {string} f
 * @param {string} src
 */
function unsuppressed(f, src) {
  const sup = scanSuppressions(`${f}.py`, src, null);
  const fileWide = sup.some((s) => /^(?:ruff|flake8): noqa(?: E501)?$/.test(s.subject));
  const lines = new Set(sup.filter((s) => /^noqa(?: |$)/.test(s.subject)).map((s) => s.line));
  return src.split('\n').map((l, i) => [l.length, i + 1]).filter(([n, i]) => n > 20 && !fileWide && !lines.has(i)).map(([, i]) => i);
}

test('suppressions: Python file-level noqa, raw and triple strings, backslash-newlines (recorded ruff 0.16.6 results)', () => {
  for (const [f, src, expected] of PY_CORPUS) assert.deepEqual(unsuppressed(f, src), expected, f);
  assert.deepEqual(scanSuppressions('m.py', '# flake8: noqa\nx = 1\n', null).map((s) => s.subject), ['flake8: noqa']);
  assert.deepEqual(scanSuppressions('m.py', 'x = 1  # flake8: noqa\n', null), [], 'trailing file-level directives suppress nothing');
});

test('suppressions: Python results agree with the real ruff', { skip: !HAVE_RUFF && 'set SQUARE2_TOOLS_REPO to a repository with python/.venv/bin/ruff' }, () => {
  const dir = engineTemp('square2-pyc-');
  for (const [f, src] of PY_CORPUS) writeFileSync(join(dir, `${f}.py`), src);
  const res = spawnSync(RUFF, ['check', '--isolated', '--select', 'E501', '--line-length', '20', '--output-format', 'json', '--no-cache', '--exit-zero', '.'], { cwd: dir, encoding: 'utf8' });
  /** @type {Map<string, number[]>} */
  const byFile = new Map();
  for (const d of JSON.parse(res.stdout)) {
    const f = d.filename.split('/').at(-1).replace(/\.py$/, '');
    byFile.set(f, [...(byFile.get(f) ?? []), d.location.row].sort((a, b) => a - b));
  }
  for (const [f, src] of PY_CORPUS) assert.deepEqual(unsuppressed(f, src), byFile.get(f) ?? [], f);
});

/** @param {string} [id] @param {Record<string, unknown>} [extra] */
const suppress = (id = 'S2-SUPPRESS-ANY', extra = {}) => guardrail(id, 'suppressions', {}, { scope: ['apps/**', 'python/**'], ...extra });

/** @param {Record<string, string>} files */
const tree = (files) => writeTree(engineTemp(), files);

test('suppressions engine: script files are lexed by the repository typescript in a program started through ctx.run', async () => {
  const dir = tree({ 'apps/a.ts': 'const x = 1; // eslint-disable-line no-console\n// @ts-ignore -- old types\nexport const y: number = x;\n', 'python/m.py': 'x = 1  # noqa: E501\n', 'docs/a.ts': '// @ts-ignore\n' });
  const rec = recordingRun(run);
  const res = await check.check(engineContext({ root: dir, repoRoot: REPO, guardrails: [suppress(), suppress('S2-SUPPRESS-REASON', { require_reason: true })], run: rec.run }));
  assert.equal(res.version, `typescript ${ts.version}`);
  assert.deepEqual(res.unknown, []);
  assert.deepEqual(res.findings, [
    { guardrail: 'S2-SUPPRESS-ANY', path: 'apps/a.ts', line: 1, subject: 'eslint-disable-line no-console', message: 'has suppression eslint-disable-line no-console' },
    { guardrail: 'S2-SUPPRESS-ANY', path: 'apps/a.ts', line: 2, subject: '@ts-ignore', message: 'has suppression @ts-ignore' },
    { guardrail: 'S2-SUPPRESS-REASON', path: 'apps/a.ts', line: 1, subject: 'eslint-disable-line no-console', message: 'has suppression eslint-disable-line no-console without a reason' },
    { guardrail: 'S2-SUPPRESS-ANY', path: 'python/m.py', line: 1, subject: 'noqa E501', message: 'has suppression noqa E501' },
    { guardrail: 'S2-SUPPRESS-REASON', path: 'python/m.py', line: 1, subject: 'noqa E501', message: 'has suppression noqa E501 without a reason' },
  ]);
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].argv[0], process.execPath);
  assert.equal(rec.calls[0].opts.cwd, REPO);
  assert.deepEqual(JSON.parse(rec.calls[0].opts.input ?? ''), ['apps/a.ts']);
});

test('suppressions engine: no typescript for script files is S2-ENGINE-MISSING; Python-only scopes need none', async () => {
  const dir = tree({ 'package.json': '{}', 'apps/a.ts': '// @ts-ignore\nexport {};\n', 'python/m.py': 'x = 1  # noqa\n' });
  const saved = process.env.SQUARE2_TYPESCRIPT;
  process.env.SQUARE2_TYPESCRIPT = '';
  try {
    await assert.rejects(check.check(engineContext({ root: dir, guardrails: [suppress()], run })), (e) => e instanceof ToolError && e.line === "[S2-ENGINE-MISSING] suppressions needs typescript — Instead: add typescript to the repo's devDependencies");
    const rec = recordingRun(run);
    const py = await check.check(engineContext({ root: dir, guardrails: [suppress('S2-SUPPRESS-PY', { scope: ['python/**'] })], run: rec.run }));
    assert.deepEqual(py.findings.map((f) => f.subject), ['noqa']);
    assert.equal(py.version, 'builtin');
    assert.equal(rec.calls.length, 0, 'Python files are lexed without a program');
  } finally {
    if (saved === undefined) delete process.env.SQUARE2_TYPESCRIPT;
    else process.env.SQUARE2_TYPESCRIPT = saved;
  }
});

test("suppressions engine: a typescript package without the JS API is skipped for the test override", async () => {
  const fake = tree({ 'package.json': '{}', 'node_modules/typescript/package.json': '{ "name": "typescript", "version": "0.0.0-fake", "main": "index.js" }', 'node_modules/typescript/index.js': 'module.exports = { version: "0.0.0-fake" };', 'apps/a.ts': '// @ts-ignore\nexport {};\n' });
  assert.deepEqual(typescriptDirs(fake, { SQUARE2_TYPESCRIPT: OWN_TYPESCRIPT }), [fake, OWN_TYPESCRIPT]);
  assert.deepEqual(typescriptDirs(fake, { SQUARE2_TYPESCRIPT: join(fake, 'missing') }), [fake]);
  assert.deepEqual(typescriptDirs(fake, {}), [fake]);
  const saved = process.env.SQUARE2_TYPESCRIPT;
  try {
    process.env.SQUARE2_TYPESCRIPT = OWN_TYPESCRIPT;
    const res = await check.check(engineContext({ root: fake, guardrails: [suppress()], run }));
    assert.equal(res.version, `typescript ${ts.version}`, 'a package without the JS API is not usable, so the override applies');
    const own = await check.check(engineContext({ root: fake, repoRoot: REPO, guardrails: [suppress()], run }));
    assert.equal(own.version, `typescript ${ts.version}`);
    process.env.SQUARE2_TYPESCRIPT = '';
    await assert.rejects(check.check(engineContext({ root: fake, guardrails: [suppress()], run })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING');
  } finally {
    if (saved === undefined) delete process.env.SQUARE2_TYPESCRIPT;
    else process.env.SQUARE2_TYPESCRIPT = saved;
  }
});
