import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { GitError } from '../../src/base/git.mjs';
import { NOTICE_LINES, NOTICE_WIDTH, PRINTED_NOTHING, SECRET_NOTICE, gitFailure, noticeLines, noticeProgram, start, toolVersion } from '../../src/checks/engine-util.mjs';
import { check as command } from '../../src/checks/engines/command.mjs';
import { check as depcruise } from '../../src/checks/engines/depcruise.mjs';
import { check as eslint } from '../../src/checks/engines/eslint.mjs';
import { check as ruff } from '../../src/checks/engines/ruff.mjs';
import { check as suppressions } from '../../src/checks/engines/suppressions.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** A root that does not lie below the temporary directory of the system nor below the home directory. */
const OUTSIDE = '/square2-no-such-root/repo';

/**
 * What Node prints when a module throws: the location, the source line and the pointer, the error,
 * the stack frames and the version.
 * @param {string} root
 * @param {string} message
 * @returns {string}
 */
function nodeCrash(root, message) {
  return [
    `file://${root}/x.mjs:3`,
    "throw new Error('broken');",
    '^',
    '',
    `Error: ${message}`,
    `    at file://${root}/x.mjs:3:7`,
    '    at ModuleJob.run (node:internal/modules/esm/module_job:271:25)',
    '',
    'Node.js v22.22.1',
    '',
  ].join('\n');
}

/**
 * A stand-in for a second Node program that crashes: exit 1, the crash of Node on standard error.
 * Other programs go to the fake runner.
 * @param {string} root
 * @returns {import('../../src/base/process.mjs').Run}
 */
function crashingReader(root) {
  return async (argv, opts) => {
    if (!argv.includes('--eval')) return fakeRun(argv, opts);
    return { code: 1, signal: null, stdout: `partial ${Date.now()}\n`, stderr: nodeCrash(root, `broken at ${Date.now()} in ${root}`) };
  };
}

/**
 * Run the check twice; both must fail with the same line.
 * @param {() => import('../../src/checks/index.mjs').CheckContext & { notices: string[] }} make
 * @param {import('../../src/checks/index.mjs').Check} check
 * @returns {Promise<{ lines: string[], notices: string[][] }>}
 */
async function twice(make, check) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[][]} */
  const notices = [];
  for (let i = 0; i < 2; i++) {
    const ctx = make();
    await assert.rejects(check.check(ctx), (e) => {
      assert.ok(e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
      lines.push(e.line);
      return true;
    });
    notices.push(ctx.notices);
  }
  return { lines, notices };
}

test('the lexer of suppressions: a crash gives the same line each time; the notices hold the error line of Node, not the frames', async () => {
  const root = writeTree(engineTemp(), { 'apps/a.ts': '// @ts-ignore\nexport {};\n' });
  const g = guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] });
  const { lines, notices } = await twice(() => engineContext({ root, repoRoot: root, guardrails: [g], run: crashingReader(root) }), suppressions);
  assert.equal(lines[0], lines[1]);
  assert.equal(lines[0], '[S2-ENGINE-FAILED] the TypeScript lexer of suppressions failed: it exited 1 — Instead: check that the typescript package of the repository loads on its own; its notices show the error');
  assert.equal(notices[0]?.length, 1, (notices[0] ?? []).join('\n'));
  assert.match(notices[0]?.[0] ?? '', /^the TypeScript lexer of suppressions: Error: broken at \d+ in \.$/);
});

test('the configuration reader of depcruise: a crash gives the same line each time; the notices hold the error line with the root as .', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.cjs': 'module.exports = {};\n', 'src/a.ts': 'export {};\n' });
  const g = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
  const { lines, notices } = await twice(() => engineContext({ root, guardrails: [g], run: crashingReader(root) }), depcruise);
  assert.equal(lines[0], lines[1]);
  assert.equal(lines[0], '[S2-ENGINE-FAILED] cannot load .dependency-cruiser.cjs: the dependency-cruiser configuration reader failed: it exited 1 — Instead: make the dependency-cruiser config load on its own; the notices show its error');
  assert.equal(notices[0]?.length, 1, (notices[0] ?? []).join('\n'));
  assert.match(notices[0]?.[0] ?? '', /^the dependency-cruiser configuration reader: Error: broken at \d+ in \.$/);
});

test('the configuration reader of depcruise: a configuration that throws a new message each time gives the same line; the message is a notice', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.cjs': 'throw new Error(`broken at ${Date.now()} ${Math.random()} in ${__dirname}`);\n', 'src/a.ts': 'export {};\n' });
  const g = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
  const { lines, notices } = await twice(() => engineContext({ root, guardrails: [g], run: fakeRun }), depcruise);
  assert.equal(lines[0], lines[1]);
  assert.match(lines[0] ?? '', /^\[S2-ENGINE-FAILED\] cannot load \.dependency-cruiser\.cjs: loading it threw an error — /);
  assert.equal(notices[0]?.length, 1);
  assert.match(notices[0]?.[0] ?? '', /^the dependency-cruiser configuration reader: \.dependency-cruiser\.cjs: broken at \d+ 0\.\d+ in \.$/);
});

test('the configuration reader of depcruise: no result line and an exit 0 give the line and the output of the reader as notices', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.cjs': 'module.exports = {};\n', 'src/a.ts': 'export {};\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const silent = async (argv, opts) => (argv.includes('--eval') ? { code: 0, signal: null, stdout: '', stderr: `warning in ${root}/x.mjs\n` } : fakeRun(argv, opts));
  const ctx = engineContext({ root, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })], run: silent });
  await assert.rejects(depcruise.check(ctx), (e) => e instanceof ToolError && e.message === 'cannot load .dependency-cruiser.cjs: the dependency-cruiser configuration reader printed no result');
  assert.deepEqual(ctx.notices, ['the dependency-cruiser configuration reader: warning in ./x.mjs']);
});

test('ESLint that exits 2: the line holds only the exit code; its last lines, in their order, are notices', async () => {
  const root = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n', 'src/a.ts': 'console.log(1);\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const broken = async (argv) => (argv.includes('--version')
    ? { code: 0, signal: null, stdout: 'v9.0.0\n', stderr: '' }
    : { code: 2, signal: null, stdout: '', stderr: `Oops! Something went wrong at ${Date.now()}\nzzz first\naaa second   \n` });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['src/**'] })], run: broken });
  await assert.rejects(eslint.check(ctx), (e) => e instanceof ToolError && e.line === '[S2-ENGINE-FAILED] eslint exited 2 — Instead: run eslint on its own and fix the configuration error that its notices show');
  assert.equal(ctx.notices.length, 3);
  assert.match(ctx.notices[0] ?? '', /^eslint: Oops! Something went wrong at \d+$/);
  assert.deepEqual(ctx.notices.slice(1), ['eslint: zzz first', 'eslint: aaa second']);
});

test('ESLint that prints no JSON and exits 1: the line names the exit code; its output is a notice', async () => {
  const root = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n', 'src/a.ts': 'console.log(1);\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const broken = async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: 'v9.0.0\n', stderr: '' } : { code: 1, signal: null, stdout: 'not json\n', stderr: '' });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['src/**'] })], run: broken });
  await assert.rejects(eslint.check(ctx), (e) => e instanceof ToolError && e.message === 'eslint did not print JSON (it exited 1)');
  assert.deepEqual(ctx.notices, ['eslint: not json']);
});

test('dependency-cruiser without output: the line holds only the exit code; its standard error is the notice', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.json': '{ "forbidden": [] }\n', 'src/a.ts': "import pg from 'pg';\n" });
  /** @type {import('../../src/base/process.mjs').Run} */
  const broken = async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: '16.0.0\n', stderr: '' } : { code: 3, signal: null, stdout: '', stderr: `ERROR: cannot read ${root}/src at ${Date.now()}\n` });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })], run: broken });
  await assert.rejects(depcruise.check(ctx), (e) => e instanceof ToolError && e.line === '[S2-ENGINE-FAILED] dependency-cruiser exited 3 without output — Instead: run dependency-cruiser on its own and fix the error that its notices show');
  assert.equal(ctx.notices.length, 1);
  assert.match(ctx.notices[0] ?? '', /^dependency-cruiser: ERROR: cannot read \.\/src at \d+$/);
});

test('dependency-cruiser that exits 2 and prints one word: the line names the exit code; the word is the notice', async () => {
  const root = writeTree(engineTemp(), { '.dependency-cruiser.json': '{ "forbidden": [] }\n', 'src/a.ts': "import pg from 'pg';\n" });
  /** @type {import('../../src/base/process.mjs').Run} */
  const broken = async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: '16.0.0\n', stderr: '' } : { code: 2, signal: null, stdout: 'Usage\n', stderr: '' });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] })], run: broken });
  await assert.rejects(depcruise.check(ctx), (e) => e instanceof ToolError && e.message === 'dependency-cruiser did not print JSON (it exited 2)');
  assert.deepEqual(ctx.notices, ['dependency-cruiser: Usage']);
});

test('ruff that names a file outside the repository: a fixed line without a path; the notice shows what ruff printed', async () => {
  const root = writeTree(engineTemp(), { 'python/a.py': 'x = 1\n' });
  const elsewhere = '/square2-no-such-place/b.py';
  /** @type {import('../../src/base/process.mjs').Run} */
  const outside = async (argv) => (argv.includes('--version')
    ? { code: 0, signal: null, stdout: 'ruff 1\n', stderr: '' }
    : { code: 0, signal: null, stdout: JSON.stringify([{ code: null, filename: elsewhere, message: 'SyntaxError: x', location: { row: 1, column: 1 } }]), stderr: '' });
  const ctx = engineContext({ root, guardrails: [guardrail('S2-PY-X', 'ruff', {}, { scope: ['python/**'] })], run: outside });
  await assert.rejects(ruff.check(ctx), (e) => e instanceof ToolError && e.line === '[S2-ENGINE-FAILED] ruff reported a file outside the repository — Instead: check the ruff command and its arguments; the notices show what ruff printed');
  assert.equal(ctx.notices.length, 1);
  assert.ok((ctx.notices[0] ?? '').startsWith('ruff: [{"code":null,"filename":"/square2-no-such-place/b.py"'), ctx.notices[0]);
});

test('a command that is not there, given as {repo}/...: the line and the fix name it as the model writes it', async () => {
  const root = engineTemp();
  const ctx = engineContext({ root, guardrails: [guardrail('S2-CMD-X', 'command', { argv: ['{repo}/tools/missing.mjs', '{root}'] })], run: (await import('../../src/base/process.mjs')).run });
  await assert.rejects(command.check(ctx), (e) => e instanceof ToolError && e.line === '[S2-ENGINE-MISSING] cannot run the command of guardrail S2-CMD-X ({repo}/tools/missing.mjs): not found — Instead: install {repo}/tools/missing.mjs or fix check.options.argv of guardrail S2-CMD-X in .square2/guardrails.json');
});

test('start: another error of the system is named by its code; a stop gives the last lines as notices', async () => {
  const dir = engineTemp();
  /** @type {string[]} */
  const notices = [];
  const how = { label: 'the program', notice: (/** @type {string} */ l) => { notices.push(l); }, roots: [dir] };
  /** @type {import('../../src/base/process.mjs').Run} */
  const denied = async () => { throw Object.assign(new Error(`spawn ${dir}/noexec.sh EACCES`), { code: 'EACCES', errno: -13 }); };
  await assert.rejects(start(denied, [`${dir}/noexec.sh`], { cwd: dir }, how), (e) => e instanceof ToolError && e.message === 'the program could not start (EACCES)');
  /** @type {import('../../src/base/process.mjs').Run} */
  const big = async () => { throw Object.assign(new RangeError(`stdout maxBuffer length exceeded in ${dir}`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }); };
  await assert.rejects(start(big, ['x'], { cwd: dir }, how), (e) => e instanceof ToolError && e.message === 'the program printed more than the output limit');
  assert.deepEqual(notices, []);
  /** @type {import('../../src/base/process.mjs').Run} */
  const killed = async () => ({ code: null, signal: 'SIGKILL', stdout: '', stderr: `working in ${dir}\nkilled\n` });
  await assert.rejects(start(killed, ['x'], { cwd: dir }, how), (e) => e instanceof ToolError && e.message === 'the program was stopped by SIGKILL');
  assert.deepEqual(notices, ['the program: working in .', 'the program: killed']);
  notices.length = 0;
  /** @type {import('../../src/base/process.mjs').Run} */
  const late = async () => ({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true });
  await assert.rejects(start(late, ['x'], { cwd: dir, timeoutMs: 1000 }, how), (e) => e instanceof ToolError && e.message === 'the program was stopped by SIGTERM: the time limit of 1 s ran out');
  assert.deepEqual(notices, [`the program: ${PRINTED_NOTHING}`]);
});

test('toolVersion: a --version that does not exit 0 is unknown, whatever it printed', async () => {
  /** @type {import('../../src/base/process.mjs').Run} */
  const failing = async () => ({ code: 2, signal: null, stdout: `error at ${Date.now()}\n`, stderr: '' });
  assert.equal(await toolVersion(failing, ['t'], '/', { label: 't', notice: () => {}, roots: [] }), 'unknown');
  /** @type {import('../../src/base/process.mjs').Run} */
  const fine = async () => ({ code: 0, signal: null, stdout: 'tool 1.2.3\n', stderr: '' });
  assert.equal(await toolVersion(fine, ['t'], '/', { label: 't', notice: () => {}, roots: [] }), 'tool 1.2.3');
});

test('noticeLines: colour sequences out, crash locators out, trailing white space out, paths replaced, the last lines, secrets hidden, cut', () => {
  const root = engineTemp();
  const many = Array.from({ length: NOTICE_LINES + 3 }, (_, i) => `line ${i}`).join('\n');
  assert.deepEqual(noticeLines(many, [root]), Array.from({ length: NOTICE_LINES }, (_, i) => `line ${i + 3}`));
  assert.deepEqual(noticeLines(`${root}/a.ts:1 bad\n"${root}" ${root}x\n\n`, [root]), ['./a.ts:1 bad', `"." <tmp>/${basename(root)}x`]);
  assert.deepEqual(noticeLines(`${join(tmpdir(), 'x')} y`, [root]), ['<tmp>/x y']);
  assert.deepEqual(noticeLines(`Error in ${OUTSIDE}.\nsee ${OUTSIDE}. now\n${OUTSIDE}.x`, [OUTSIDE]), ['Error in ..', 'see .. now', `${OUTSIDE}.x`]);
  assert.deepEqual(noticeLines(`\u001b[31m${OUTSIDE}/a.ts\u001b[0m: bad`, [OUTSIDE]), ['./a.ts: bad']);
  assert.deepEqual(noticeLines(`config in ${homedir()}/.tool/rc`, []), ['config in ~/.tool/rc']);
  assert.deepEqual(noticeLines('trailing   \t\nkept  inside', []), ['trailing', 'kept  inside']);
  assert.deepEqual(noticeLines(nodeCrash(OUTSIDE, 'boom'), [OUTSIDE]), ['Error: boom']);
  assert.deepEqual(noticeLines('    at main (file:///x.mjs:1:2)\nNode.js v22.1.0', []), ['    at main (file:///x.mjs:1:2)', 'Node.js v22.1.0'], 'output of nothing but locators is kept');
  assert.deepEqual(noticeLines(`token ${'ghp_' + 'Z'.repeat(36)}`, [root]), [SECRET_NOTICE]);
  const long = noticeLines('x'.repeat(NOTICE_WIDTH + 10), [root])[0] ?? '';
  assert.equal(long, `${'x'.repeat(NOTICE_WIDTH)} [cut at ${NOTICE_WIDTH} characters]`);
});

test('noticeProgram: standard error first, else standard output, else that the program printed nothing', () => {
  /** @type {string[]} */
  const seen = [];
  const notice = (/** @type {string} */ l) => { seen.push(l); };
  noticeProgram(notice, 'p', { stdout: 'out', stderr: 'err' }, []);
  noticeProgram(notice, 'p', { stdout: 'only out\n', stderr: '  \n' }, []);
  noticeProgram(notice, 'p', { stdout: '', stderr: '' }, []);
  assert.deepEqual(seen, ['p: err', 'p: only out', `p: ${PRINTED_NOTHING}`]);
});

test('gitFailure: the line says what git was doing and how it ended; what git printed and the signal are notices', () => {
  /** @type {string[]} */
  const notices = [];
  const err = new GitError(`git status failed: fatal: not a git repository: ${OUTSIDE}/.git`, { code: 128, stderr: `fatal: not a git repository: ${OUTSIDE}/.git\n` });
  const line = gitFailure(err, 'taking the status of the tree', 'make git work', (l) => notices.push(l), [OUTSIDE]);
  assert.equal(line.line, '[S2-TOOL] git failed while taking the status of the tree: it exited 128 — Instead: make git work');
  assert.deepEqual(notices, ['git (taking the status of the tree): fatal: not a git repository: ./.git']);
  notices.length = 0;
  const stopped = gitFailure(new GitError('git status ended by SIGTERM', { code: null, stderr: 'fatal: interrupted\n' }), 'taking the status of the tree', 'make git work', (l) => notices.push(l), [OUTSIDE]);
  assert.equal(stopped.message, 'git failed while taking the status of the tree: it could not run or was stopped');
  assert.deepEqual(notices, ['git (taking the status of the tree): it was stopped by SIGTERM', 'git (taking the status of the tree): fatal: interrupted']);
  notices.length = 0;
  gitFailure(new GitError(`cannot run git: no directory ${OUTSIDE}/gone`, { code: null, stderr: '' }), 'listing the files of the tree', 'make git work', (l) => notices.push(l), [OUTSIDE]);
  assert.deepEqual(notices, ['git (listing the files of the tree): cannot run git: no directory ./gone']);
  assert.ok(!REPO.includes(OUTSIDE));
});

test('a stop of ESLint, dependency-cruiser or ruff names the tool, never the path that was started; a missing ruff is named as the policy writes it', async () => {
  const root = writeTree(engineTemp(), { 'eslint.config.mjs': 'export default [];\n', '.dependency-cruiser.json': '{ "forbidden": [] }\n', 'src/a.ts': "import pg from 'pg';\n", 'python/a.py': 'x = 1\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const stopped = async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: 'v1\n', stderr: '' } : { code: null, signal: 'SIGTERM', stdout: '', stderr: '' });
  const cases = /** @type {Array<[import('../../src/checks/index.mjs').Check, import('../../src/model/guardrails.mjs').Guardrail, string, Record<string, any>]>} */ ([
    [eslint, guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }, { scope: ['src/**'] }), 'eslint was stopped by SIGTERM', {}],
    [depcruise, guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] }), 'dependency-cruiser was stopped by SIGTERM', {}],
    [ruff, guardrail('S2-PY-X', 'ruff', {}, { scope: ['python/**'] }), 'ruff was stopped by SIGTERM', { engines: { ruff: { command: ['python/.venv/bin/ruff'] } } }],
  ]);
  for (const [check, g, message, policy] of cases) {
    const ctx = engineContext({ root, guardrails: [g], run: stopped, policy });
    await assert.rejects(check.check(ctx), (e) => e instanceof ToolError && e.message === message, message);
    assert.deepEqual(ctx.notices, [`${message.split(' was ')[0]}: ${PRINTED_NOTHING}`]);
  }
  /** @type {import('../../src/base/process.mjs').Run} */
  const absent = async () => { throw Object.assign(new Error(`spawn ${root}/python/.venv/bin/ruff ENOENT`), { code: 'ENOENT', errno: -2 }); };
  const ctx = engineContext({ root, guardrails: [guardrail('S2-PY-X', 'ruff', {}, { scope: ['python/**'] })], run: absent, policy: { engines: { ruff: { command: ['python/.venv/bin/ruff'] } } } });
  await assert.rejects(ruff.check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && e.message === 'cannot run python/.venv/bin/ruff');
});

test('the lexer of suppressions that prints no result, and ruff that prints no JSON: the line, and the output of the program as notices', async () => {
  const root = writeTree(engineTemp(), { 'apps/a.ts': '// @ts-ignore\nexport {};\n', 'python/a.py': 'x = 1\n' });
  /** @type {import('../../src/base/process.mjs').Run} */
  const quiet = async (argv, opts) => (argv.includes('--eval') ? { code: 0, signal: null, stdout: '', stderr: 'loaded a plugin\n' } : fakeRun(argv, opts));
  const lexer = engineContext({ root, repoRoot: REPO, guardrails: [guardrail('S2-SUP-ANY', 'suppressions', {}, { scope: ['apps/**'] })], run: quiet });
  await assert.rejects(suppressions.check(lexer), (e) => e instanceof ToolError && e.message === 'the TypeScript lexer of suppressions printed no result');
  assert.deepEqual(lexer.notices, ['the TypeScript lexer of suppressions: loaded a plugin']);
  /** @type {import('../../src/base/process.mjs').Run} */
  const prose = async (argv) => (argv.includes('--version') ? { code: 0, signal: null, stdout: 'ruff 1\n', stderr: '' } : { code: 0, signal: null, stdout: 'All checks passed!\n', stderr: '' });
  const py = engineContext({ root, guardrails: [guardrail('S2-PY-X', 'ruff', {}, { scope: ['python/**'] })], run: prose });
  await assert.rejects(ruff.check(py), (e) => e instanceof ToolError && e.message === 'ruff did not print JSON');
  assert.deepEqual(py.notices, ['ruff: All checks passed!']);
});

test('a command whose subjects hold the path of the checkout: one notice for the guardrail; the findings stay as the program gave them', async () => {
  const root = writeTree(engineTemp(), { 'src/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' });
  const print = 'const p = require("node:path"); const r = process.env.SQUARE2_ROOT; for (const f of ["src/a.ts", "src/b.ts"]) console.log(JSON.stringify({ path: p.join(r, f), subject: "in " + p.join(r, f) }))';
  const g = guardrail('S2-CMD-ABS', 'command', { argv: ['node', '-e', print] }, { scope: ['src/**'] });
  const ctx = engineContext({ root, guardrails: [g], run: (await import('../../src/base/process.mjs')).run });
  const res = await command.check(ctx);
  assert.deepEqual(res.findings.map((f) => f.subject), [`in ${join(realpathSync(root), 'src/a.ts')}`, `in ${join(realpathSync(root), 'src/b.ts')}`]);
  assert.deepEqual(ctx.notices, ['notice: guardrail S2-CMD-ABS: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root']);
  const relative = guardrail('S2-CMD-REL', 'command', { argv: ['node', '-e', 'console.log(JSON.stringify({ path: "src/a.ts", subject: "plain" }))'] }, { scope: ['src/**'] });
  const quiet = engineContext({ root, guardrails: [relative], run: (await import('../../src/base/process.mjs')).run });
  assert.equal((await command.check(quiet)).findings.length, 1);
  assert.deepEqual(quiet.notices, []);
});

test('the notice of a subject with the path of the checkout: the path counts only as a whole, for each root of the run as written and as real path', async () => {
  const { run } = await import('../../src/base/process.mjs');
  const base = realpathSync(engineTemp('square2-roots-'));
  const realTree = writeTree(join(base, 'tree'), { 'src/a.ts': 'export {};\n' });
  const realModel = writeTree(join(base, 'model'), { 'README.md': 'model\n' });
  const linkTree = join(base, 'tree-link');
  const linkModel = join(base, 'model-link');
  symlinkSync(realTree, linkTree);
  symlinkSync(realModel, linkModel);
  const own = 'notice: guardrail S2-CMD-SUBJECT: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root';
  /** @param {string} subject @param {'tree' | 'fixture'} mode */
  const noticesFor = async (subject, mode) => {
    const g = guardrail('S2-CMD-SUBJECT', 'command', { argv: ['node', '-e', 'console.log(JSON.stringify({ path: "src/a.ts", subject: process.argv[1] }))', subject] }, { scope: ['src/**'] });
    const ctx = mode === 'fixture'
      ? engineContext({ root: linkTree, repoRoot: linkModel, mode: 'fixture', guardrails: [g], run })
      : engineContext({ root: linkTree, guardrails: [g], run });
    const res = await command.check(ctx);
    assert.deepEqual(res.findings.map((f) => f.subject), [subject]);
    return ctx.notices;
  };
  assert.deepEqual(await noticesFor(`${realTree}lication/data`, 'tree'), [], 'a path that only starts like the root');
  assert.deepEqual(await noticesFor(`x${realTree}/a`, 'tree'), [], 'the root inside a longer name');
  assert.deepEqual(await noticesFor(`in ${realModel}/data`, 'fixture'), [own], 'the root of the model, as real path, during a run on a fixture');
  assert.deepEqual(await noticesFor(`in ${linkModel}/data`, 'fixture'), [own], 'the root of the model as written');
  assert.deepEqual(await noticesFor(`in ${realTree}/data`, 'fixture'), [own], 'the checked tree as real path');
  assert.deepEqual(await noticesFor(`in ${linkTree}/data`, 'fixture'), [own], 'the checked tree as written');
});
