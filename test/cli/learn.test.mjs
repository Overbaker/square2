import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIN, TODAY, cli, shown, simpleRepo } from '../support/cli-fixture.mjs';
import { impactRepo } from '../support/impact-fixture.mjs';
import { CANDIDATE_ID, candidateFiles, candidateRecord, headDay, historyRepo, treeState } from '../support/learn-fixture.mjs';
import { cleanup, decision, tempDir } from '../support/model-fixture.mjs';
import { heldReplay } from '../support/cli-signals.mjs';

after(cleanup);

const LEDGER = '.square2/ledger/defects.jsonl';

/** A repository of the simple model with three commits after the model and a ledger of two defects. */
function ledgerRepo() {
  const repo = simpleRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']).slice(0, 12);
  /** @type {string[]} */
  const shas = [];
  for (const n of [1, 2, 3]) {
    repo.put(`docs/note-${n}.md`, `note ${n}\n`);
    shas.push(repo.commit(`commit ${n}`).slice(0, 12));
  }
  const [c1 = '', c2 = '', c3 = ''] = shas;
  /** @param {Array<Record<string, unknown>>} lines */
  const ledger = (lines) => repo.put(LEDGER, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  ledger([
    { id: 1, introducing: c1, fix: c2, class: 'tests', caught_by: ['S2-TESTS-RUN'], correction: 'test', summary: 'caught by the tests' },
    { id: 2, introducing: c1, fix: c3, class: 'gate', caught_by: [], correction: 'test', summary: 'escaped the gate' },
  ]);
  return { repo, c0, c1, c2, c3, ledger };
}

test('ledger --check: exit 0 on a valid ledger; ledger --print-recall prints one row for each layer', async () => {
  const { repo } = ledgerRepo();
  const check = await cli(['ledger', '--check'], { cwd: repo.root });
  assert.equal(check.code, 0, shown(check));
  assert.equal(check.stdout, '');
  assert.equal(check.stderr, 'square2 ledger: valid\n');
  const recall = await cli(['ledger', '--print-recall'], { cwd: repo.root });
  assert.equal(recall.code, 0, shown(recall));
  assert.equal(recall.stdout, 'gate: 0 of 1\ntests: 1 of 1 (#1)\nreview: 0 of 0\nhuman: 0 of 0\n');
  const both = await cli(['ledger', '--check', '--print-recall'], { cwd: repo.root });
  assert.equal(both.stdout, recall.stdout);
  const plain = await cli(['ledger'], { cwd: repo.root });
  assert.equal(plain.stdout, recall.stdout, 'without an option the recall is printed');
});

test('Fix before the defect: ledger --check exits 1 naming the defect, and the recall says not valid', async () => {
  const { repo, c0, c2, ledger } = ledgerRepo();
  ledger([{ id: 4, introducing: c2, fix: c0, class: 'tests', caught_by: [], correction: 'test', summary: 'fix before the defect' }]);
  const r = await cli(['ledger', '--check'], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.equal(r.stdout, `[ARCH-LEDGER] ${LEDGER}:1 defect 4: fix ${c0} does not descend from introducing ${c2} — Instead: ${r.stdout.split(' — Instead: ')[1]?.trim()}\n`);
  assert.match(r.stderr, /^square2 ledger: 1 finding\(s\)$/m);
  const recall = await cli(['ledger', '--print-recall'], { cwd: repo.root });
  assert.equal(recall.code, 1);
  assert.match(recall.stdout, /^ledger: not valid$/m);
  assert.doesNotMatch(recall.stdout, /of \d/);
});

test('Unknown catcher: ledger --check exits 1 naming the id', async () => {
  const { repo, c1, c2, ledger } = ledgerRepo();
  ledger([{ id: 7, introducing: c1, fix: c2, class: 'tests', caught_by: ['NO-SUCH-CHECK'], correction: 'test', summary: 'x' }]);
  const r = await cli(['ledger', '--check'], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /defect 7: caught_by NO-SUCH-CHECK is no guardrail and no layer/);
});

test('replay --guardrail --commit: the report on standard output, fires on the commit and not on its parent, the tree unchanged', async () => {
  const { repo, c0, c1 } = historyRepo();
  const before = treeState(repo.root);
  const r = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.deepEqual(JSON.parse(r.stdout), { schema_version: 2, guardrail: 'S2-NO-VENDOR', commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
  assert.match(r.stderr, new RegExp(`^replay S2-NO-VENDOR on ${c1.slice(0, 12)}: fires, parent ${c0.slice(0, 12)} does not fire, fires newly$`, 'm'));
  assert.match(r.stderr, /^ {2}\[S2-NO-VENDOR\] src\/b\.ts:1 matches from 'vendor'/m);
  assert.ok(!r.stdout.includes(repo.root) && !r.stderr.includes(repo.root) && !r.stderr.includes(tmpdir()));
  assert.deepEqual(treeState(repo.root), before);
});

test('replay --out writes the report whole there and nowhere else; --since gives a list of reports', async () => {
  const { repo, c1, c2 } = historyRepo();
  const before = treeState(repo.root);
  const out = tempDir('square2-cli-replay-');
  const file = join(out, 'S2-NO-VENDOR.json');
  const r = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c2, '--out', file], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^replay report written to S2-NO-VENDOR\.json$/m);
  assert.ok(!r.stderr.includes(out), 'no temporary directory in the output');
  assert.deepEqual(readdirSync(out), ['S2-NO-VENDOR.json']);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([doc.commit.fires, doc.parent.fires], [true, true], 'the parent already fires');
  assert.deepEqual(treeState(repo.root), before);
  const since = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--since', '30'], { cwd: repo.root, env: { SQUARE2_TODAY: headDay(repo.root) } });
  assert.equal(since.code, 0, shown(since));
  const list = JSON.parse(since.stdout);
  assert.ok(Array.isArray(list));
  assert.ok(list.some((/** @type {any} */ x) => x.commit.sha === c1 && x.commit.fires && !x.parent.fires));
});

test('Candidate from a temporary directory: replay --candidate --fixtures writes only where --out says', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord());
  const before = treeState(repo.root);
  const outFile = join(files.dir, 'report.json');
  const r = await cli(['replay', '--candidate', files.file, '--fixtures', files.fixtures, '--commit', c1, '--out', outFile], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  const doc = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.equal(doc.guardrail, CANDIDATE_ID);
  assert.equal(doc.commit.fires, true);
  assert.deepEqual(treeState(repo.root), before);
  const noFixtures = await cli(['replay', '--candidate', files.file, '--commit', c1], { cwd: repo.root });
  assert.equal(noFixtures.code, 2, shown(noFixtures));
  assert.deepEqual([noFixtures.stdout, /^\[S2-USAGE\] a candidate needs its fixtures/.test(noFixtures.stderr)], ['', true], shown(noFixtures));
});

test('replay errors: an unknown guardrail, a commit that does not resolve, both modes, an unwritable --out', async () => {
  const { repo, c1 } = historyRepo();
  const unknown = await cli(['replay', '--guardrail', 'S2-NOPE', '--commit', c1], { cwd: repo.root });
  assert.equal(unknown.code, 2);
  assert.deepEqual([unknown.stdout, /^\[S2-USAGE\] the model has no guardrail "S2-NOPE"/.test(unknown.stderr)], ['', true], shown(unknown));
  const bad = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', 'f'.repeat(40)], { cwd: repo.root });
  assert.equal(bad.code, 2);
  assert.deepEqual([bad.stdout, /^\[S2-HISTORY\] /.test(bad.stderr)], ['', true], shown(bad));
  const both = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1, '--since', '3'], { cwd: repo.root });
  assert.equal(both.code, 2);
  assert.deepEqual([both.stdout, /^\[S2-USAGE\] replay needs exactly one of a commit and a number of days/.test(both.stderr)], ['', true], shown(both));
  const nowhere = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1, '--out', 'no/dir/r.json'], { cwd: repo.root });
  assert.equal(nowhere.code, 2);
  assert.deepEqual([nowhere.stdout, /^\[S2-TOOL\] cannot write no\/dir\/r\.json \(ENOENT\)/m.test(nowhere.stderr)], ['', true], shown(nowhere));
  assert.equal(existsSync(join(repo.root, 'no')), false);
});

/**
 * A runner that plays `pnpm run <script>`: the scripts in `failing` exit 7 with a line on standard
 * error, every other one passes.
 * @param {string[]} [failing]
 * @returns {import('../../src/base/process.mjs').Run}
 */
function scriptsRun(failing = []) {
  return async (argv) => {
    if (argv[0] !== 'pnpm' || argv[1] !== 'run') throw new Error(`unexpected program ${argv.join(' ')}`);
    return failing.includes(/** @type {string} */ (argv[2])) ? { code: 7, signal: null, stdout: '', stderr: 'it broke\n' } : { code: 0, signal: null, stdout: 'fine\n', stderr: '' };
  };
}
const scripts = scriptsRun();

test('impact --files: the selected journey ids on standard output, exit 0; --explain and --json', async () => {
  const repo = impactRepo();
  const r = await cli(['impact', '--files', 'pylibs/lib-b/pyproject.toml'], { cwd: repo.root, run: scripts });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'second\n');
  const store = await cli(['impact', '--files', 'packages/pkg-a/src/index.ts'], { cwd: repo.root, run: scripts });
  assert.equal(store.stdout, 'first\nsecond\n', 'pkg-a writes the store of lib-b');
  const explain = await cli(['impact', '--files', 'pylibs/lib-b/pyproject.toml', '--explain'], { cwd: repo.root, run: scripts });
  assert.match(explain.stdout, /^second: /m);
  assert.match(explain.stdout, /^impact: 1 selected, 1 command\(s\)$/m);
  const json = await cli(['impact', '--json', '--files', 'packages/pkg-a/src/index.ts', 'pylibs/lib-b/pyproject.toml'], { cwd: repo.root, run: scripts });
  const doc = JSON.parse(json.stdout);
  assert.deepEqual(doc.journeys.map((/** @type {any} */ j) => j.id), ['first', 'second']);
  assert.deepEqual(doc.paths, ['packages/pkg-a/src/index.ts', 'pylibs/lib-b/pyproject.toml']);
  const outside = await cli(['impact', '--files', 'nowhere/x.txt'], { cwd: repo.root, run: scripts });
  assert.equal(outside.code, 0);
  assert.equal(outside.stdout, 'first\nsecond\nthird\n', 'Path outside every unit: every journey');
});

test('impact --base: the changes since the base; a base that does not resolve selects every journey', async () => {
  const repo = impactRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  repo.put('pylibs/lib-b/pyproject.toml', '[project]\nname = "lib-b"\n');
  repo.commit('change lib-b');
  const r = await cli(['impact', '--base', base], { cwd: repo.root, run: scripts });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'second\n');
  const doubt = await cli(['impact', '--base', 'f'.repeat(40), '--explain'], { cwd: repo.root, run: scripts });
  assert.equal(doubt.code, 0, shown(doubt));
  assert.match(doubt.stdout, /^all journeys: the base "f+" does not name a commit$/m);
  assert.match(doubt.stderr, /^\[S2-HISTORY\] /m);
  const none = await cli(['impact'], { cwd: repo.root, run: scripts });
  assert.equal(none.code, 2);
  assert.match(none.stdout, /^\[S2-USAGE\] impact needs a base or the changed paths/);
});

test('impact --run hermetic: each command once, the lines as each ends on standard error, then the results in command order; exit 1 when one fails', async () => {
  const repo = impactRepo();
  const files = ['--files', 'packages/pkg-a/src/index.ts', 'pylibs/lib-b/pyproject.toml'];
  const pass = await cli(['impact', ...files, '--run', 'hermetic'], { cwd: repo.root, run: scripts });
  assert.equal(pass.code, 0, shown(pass));
  assert.match(pass.stdout, /^first\nsecond\nPASS pnpm run prove \(\d+\.\ds\): first, second\n$/);
  assert.match(pass.stderr, /^PASS pnpm run prove \(\d+\.\ds\): first, second$/m);
  const fail = await cli(['impact', ...files, '--run', 'hermetic'], { cwd: repo.root, run: scriptsRun(['prove']) });
  assert.equal(fail.code, 1, shown(fail));
  assert.match(fail.stdout, /^first\nsecond\nFAIL pnpm run prove \(\d+\.\ds\): first, second\n$/);
  assert.match(fail.stderr, /^ {2}it broke$/m);
  assert.match(fail.stderr, /^FAIL pnpm run prove /m);
  const live = await cli(['impact', ...files, '--run', 'live'], { cwd: repo.root, run: scripts });
  assert.equal(live.code, 2, shown(live));
  assert.match(live.stdout, /^first\nsecond\n\[S2-USAGE\] impact cannot run the kind "live"/);
});

test('impact writes nothing into the tree without --run', async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'untracked.txt'), 'x\n');
  const before = treeState(repo.root);
  await cli(['impact', '--files', 'packages/pkg-a/src/index.ts', '--explain'], { cwd: repo.root, run: scripts });
  assert.deepEqual(treeState(repo.root), before);
});

test('SIGINT during replay removes the temporary worktree, and the process ends by the signal', async () => {
  const slow = { id: 'S2-SLOW-X', kind: 'engine', state: 'enforce', layer: 'gate', class: 'invariant', level: 2, owner: 'team-core', law: 'The slow check passes.', proof: decision('S2-SLOW-X', 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', 'setTimeout(() => {}, 20000)'] } }, scope: ['src/**'], instead: 'wait' };
  const repo = simpleRepo((m) => {
    m.guardrails.push(slow);
    m.files['.square2/fixtures/S2-SLOW-X/bad/src/x.ts'] = 'x\n';
    m.files['.square2/fixtures/S2-SLOW-X/good/src/x.ts'] = 'x\n';
  });
  const worktrees = () => repo.git(['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  const child = spawn(process.execPath, [BIN, 'replay', '--guardrail', 'S2-SLOW-X', '--commit', 'HEAD'], { cwd: repo.root, stdio: 'ignore', env: { ...process.env, SQUARE2_TODAY: TODAY } });
  const ended = new Promise((resolve) => { child.on('exit', (_code, signal) => resolve(signal)); });
  const deadline = Date.now() + 15000;
  while (worktrees().length < 2) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('the worktree never appeared');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const tree = /** @type {string} */ (worktrees()[1]);
  child.kill('SIGINT');
  assert.equal(await ended, 'SIGINT');
  assert.equal(existsSync(tree), false);
  assert.equal(worktrees().length, 1);
});

/**
 * @param {number} pid
 * @returns {boolean} whether a process with this id still runs; an id that is no positive whole
 * number is an error (0 and negative ids name process groups)
 */
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`no process id: ${String(pid)}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {() => boolean} ready
 * @param {string} what
 */
async function until(ready, what) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * @param {string} dir
 * @returns {number[]} the process ids that the engine programs recorded: one empty file each,
 * named by its id; a name that is no positive whole number is an error
 */
function recorded(dir) {
  return readdirSync(dir).map((name) => {
    if (!/^[1-9][0-9]*$/.test(name)) throw new Error(`no process id: ${JSON.stringify(name)}`);
    return Number(name);
  });
}

/**
 * Start a replay of a slow command guardrail and wait until its engine runs. Each engine program
 * records itself as an empty file named by its process id in a directory outside the repository.
 */
async function slowReplay() {
  const engines = tempDir('square2-cli-slow-');
  const script = 'require("node:fs").writeFileSync(require("node:path").join(process.argv[1], String(process.pid)), ""); setTimeout(() => {}, 60000)';
  const slow = { id: 'S2-SLOW-X', kind: 'engine', state: 'enforce', layer: 'gate', class: 'invariant', level: 2, owner: 'team-core', law: 'The slow check passes.', proof: decision('S2-SLOW-X', 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', script, engines] } }, scope: ['src/**'], instead: 'wait' };
  const repo = simpleRepo((m) => {
    m.guardrails.push(slow);
    m.files['.square2/fixtures/S2-SLOW-X/bad/src/x.ts'] = 'x\n';
    m.files['.square2/fixtures/S2-SLOW-X/good/src/x.ts'] = 'x\n';
  });
  const worktrees = () => repo.git(['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  const child = spawn(process.execPath, [BIN, 'replay', '--guardrail', 'S2-SLOW-X', '--commit', 'HEAD'], { cwd: repo.root, stdio: 'ignore', env: { ...process.env, SQUARE2_TODAY: TODAY } });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  let exited = false;
  ended.then(() => { exited = true; });
  try {
    await until(() => exited || (worktrees().length >= 2 && readdirSync(engines).length > 0), 'the slow engine runs in the worktree');
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
  const tree = /** @type {string} */ (worktrees()[1]);
  const ids = recorded(engines);
  const engine = /** @type {number} */ (ids[0]);
  return { repo, child, ended, tree, engine, engines, worktrees };
}

/**
 * @param {Awaited<ReturnType<typeof slowReplay>>} run
 */
async function outcome(run) {
  const end = await run.ended;
  await until(() => recorded(run.engines).every((pid) => !alive(pid)), 'every engine program is gone');
  return { end, treeLeft: existsSync(run.tree), entries: run.repo.git(['worktree', 'list']).trim().split('\n').length, temps: readdirSync(join(run.tree, '..', '..')).filter((n) => n === run.tree.split('/').at(-2)) };
}

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGHUP'])) {
  test(`${signal} during replay stops the engine, removes the worktree through git and ends the process by ${signal}`, async () => {
    const run = await slowReplay();
    run.child.kill(signal);
    const r = await outcome(run);
    assert.deepEqual(r.end, { code: null, signal });
    assert.equal(r.treeLeft, false);
    assert.deepEqual(r.temps, [], 'no temporary directory is left');
    assert.equal(r.entries, 1, 'no stale entry of the worktree stays');
  });
}

test('a signal to the tool alone stops the engine that the replay started', async () => {
  const run = await slowReplay();
  assert.equal(alive(run.engine), true);
  process.kill(/** @type {number} */ (run.child.pid), 'SIGTERM');
  const r = await outcome(run);
  assert.equal(r.end.signal, 'SIGTERM');
  assert.equal(alive(run.engine), false, 'the engine does not run on in the removed directory');
  assert.equal(r.entries, 1);
});

/**
 * A replay of a fast engine whose cleanup at its normal end is held by the git wrapper: wait
 * until the wrapper holds `git worktree remove`.
 * @param {{ detached?: boolean }} [opts]
 */
async function heldCleanup(opts = {}) {
  const { repo, c1 } = historyRepo();
  const run = heldReplay(repo.root, c1, opts);
  let exited = false;
  run.ended.then(() => { exited = true; });
  await until(() => exited || existsSync(run.git.held), 'the cleanup holds at git worktree remove');
  assert.equal(exited, false, 'the replay ended before its cleanup');
  const entries = () => repo.git(['worktree', 'list']).trim().split('\n').length;
  return { ...run, entries };
}

/** @param {number} ms */
const moment = (ms) => new Promise((r) => setTimeout(r, ms));

test('a second, different signal while the first is handled is ignored: the process ends by the first, with no entry and no directory left', async () => {
  const run = await heldCleanup();
  assert.equal(alive(run.pid), true);
  process.kill(run.pid, 'SIGINT');
  await moment(200);
  assert.equal(alive(run.pid), true, 'the first signal waits for the cleanup');
  process.kill(run.pid, 'SIGTERM');
  await moment(300);
  assert.equal(alive(run.pid), true, 'the second signal is ignored while the cleanup runs');
  run.git.go();
  assert.deepEqual(await run.ended, { code: null, signal: 'SIGINT' });
  assert.equal(run.entries(), 1);
  assert.deepEqual(run.temps(), []);
});

test('a second SIGINT after the first was taken changes nothing: the process ends by SIGINT, with no entry and no directory left', async () => {
  const run = await heldCleanup();
  process.kill(run.pid, 'SIGINT');
  await moment(200);
  assert.equal(alive(run.pid), true, 'the first signal waits for the cleanup');
  process.kill(run.pid, 'SIGINT');
  await moment(300);
  assert.equal(alive(run.pid), true, 'the second signal is ignored while the cleanup runs');
  run.git.go();
  assert.deepEqual(await run.ended, { code: null, signal: 'SIGINT' });
  assert.equal(run.entries(), 1);
  assert.deepEqual(run.temps(), []);
});

test('a signal to the tool alone during the cleanup at the normal end waits for that cleanup and ends the process by the signal', async () => {
  const run = await heldCleanup();
  process.kill(run.pid, 'SIGTERM');
  await moment(200);
  assert.equal(alive(run.pid), true, 'the cleanup is not cut');
  run.git.go();
  assert.deepEqual(await run.ended, { code: null, signal: 'SIGTERM' });
  assert.equal(run.entries(), 1);
  assert.deepEqual(run.temps(), []);
});

test('a signal to the process group during the cleanup at the normal end leaves no entry and no directory', async () => {
  const run = await heldCleanup({ detached: true });
  process.kill(-run.pid, 'SIGTERM');
  run.git.go();
  assert.deepEqual(await run.ended, { code: null, signal: 'SIGTERM' });
  assert.equal(run.entries(), 1);
  assert.deepEqual(run.temps(), []);
});
