import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { impactLines, mergeJourneys, runSelected, selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, impactRepo, page, spawnError, trapGit } from '../support/impact-fixture.mjs';
import { cleanup, git, tempDir } from '../support/model-fixture.mjs';
import { failingRun } from '../support/repo-fixture.mjs';

after(cleanup);

const ALL = ['first', 'second', 'third'];

/**
 * @param {import('../../src/kernel/impact.mjs').Selection} selection
 * @param {RegExp} reason
 */
function selectsAll(selection, reason) {
  assert.equal(selection.all, true);
  assert.deepEqual(selection.journeys.map((j) => j.id), ALL);
  assert.ok(selection.reasons.some((r) => reason.test(r)), selection.reasons.join('\n'));
  for (const j of selection.journeys) assert.ok(j.reasons.some((r) => r.startsWith('every journey: ') && reason.test(r.slice('every journey: '.length))), j.reasons.join('\n'));
}

test('Path outside every unit: the only changed path lies in no unit, and every journey is selected', async () => {
  const repo = impactRepo();
  const selection = await selectJourneys({ root: repo.root, files: ['docs/decisions.md'], today: TODAY });
  selectsAll(selection, /^docs\/decisions\.md lies outside every unit$/);
  writeFileSync(join(repo.root, 'notes.txt'), 'x\n');
  selectsAll(await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY }), /^notes\.txt lies outside every unit$/);
});

test('Unknown unit: a journey that names an undeclared unit fails and names the file and the id', async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'journeys/second.md'), page(['pylibs/**'], 'units: ["unit-missing"]\n'));
  for (const options of [{ files: ['tools/app/x'] }, { base: 'HEAD' }]) {
    await assert.rejects(selectJourneys({ root: repo.root, today: TODAY, ...options }), (err) => err instanceof ToolError && err.code === 'S2-MODEL' && err.message.includes('journeys/second.md') && err.message.includes('unit-missing'));
  }
});

test('a base that does not resolve selects all journeys', async () => {
  const repo = impactRepo();
  for (const base of ['no-such-ref', '--all', '']) {
    selectsAll(await selectJourneys({ root: repo.root, base, today: TODAY }), /does not name a commit/);
  }
});

test('a shallow clone selects all journeys', async () => {
  const repo = impactRepo();
  repo.put('tools/app/more.mjs', 'export {};\n');
  repo.commit('second');
  const clone = join(tempDir('square2-impact-clone-'), 'clone');
  git(tempDir('square2-impact-cwd-'), ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone]);
  selectsAll(await selectJourneys({ root: clone, base: 'HEAD', today: TODAY }), /^the clone is shallow/);
});

test('a model or journeys that cannot be read at the base select all journeys', async () => {
  const repo = impactRepo();
  const policy = readFileSync(join(repo.root, '.square2/policy.json'), 'utf8');
  repo.put('.square2/policy.json', '{\n');
  const broken = repo.commit('broken model');
  repo.put('.square2/policy.json', policy);
  repo.commit('model again');
  selectsAll(await selectJourneys({ root: repo.root, base: broken, today: TODAY }), /^the model of the base ".*" cannot be read$/);
  repo.put('journeys/first.md', page(['packages/pkg-a/**'], 'units: ["unit-gone"]\n'));
  const badJourney = repo.commit('bad journey');
  repo.put('journeys/first.md', /** @type {string} */ (repo.files['journeys/first.md']));
  repo.commit('journey again');
  /** @type {string[]} */
  const notices = [];
  const selection = await selectJourneys({ root: repo.root, base: badJourney, today: TODAY, notice: (l) => notices.push(l) });
  selectsAll(selection, /^the journeys of the base ".*" cannot be read$/);
  assert.ok(notices.some((l) => l.includes('unit-gone')), notices.join('\n'));
});

test('a workspace tool that fails or is missing selects all journeys', async () => {
  const repo = impactRepo({ workspaces: ['pnpm'] });
  for (const outcome of [{ code: 1, signal: null, stdout: '', stderr: `boom in ${repo.root}\n` }, spawnError('ENOENT'), { code: null, signal: /** @type {NodeJS.Signals} */ ('SIGTERM'), stdout: '', stderr: '', timedOut: true }]) {
    /** @type {{ argv: string[], cwd: string }[]} */
    const calls = [];
    /** @type {string[]} */
    const notices = [];
    const selection = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/new.ts'], today: TODAY, run: failingRun('pnpm', outcome, calls), notice: (l) => notices.push(l) });
    selectsAll(selection, /^a workspace tool failed/);
    assert.ok(calls.length >= 1);
    for (const line of notices) assert.ok(!line.includes(repo.root) && !line.includes(tmpdir()), line);
  }
});

test('the declarations of the base and of the candidate are joined', () => {
  const base = { id: 'gone', file: 'journeys/gone.md', status: /** @type {const} */ ('active'), covers: ['a/**', 'b/**'], units: ['unit-a'], consumes: [], zones: [], stores: [], hermetic: 'prove', live: 'none' };
  const kept = { ...base, id: 'kept', file: 'journeys/kept.md' };
  const narrowed = { ...kept, covers: ['a/**'], status: /** @type {const} */ ('planned'), hermetic: 'other' };
  assert.deepEqual(mergeJourneys([[base, kept], [narrowed]]), [
    { id: 'gone', file: 'journeys/gone.md', status: 'active', hermetic: ['prove'], covers: ['a/**', 'b/**'], units: ['unit-a'], consumes: [], zones: [], stores: [] },
    { id: 'kept', file: 'journeys/kept.md', status: 'active', hermetic: ['prove'], covers: ['a/**', 'b/**'], units: ['unit-a'], consumes: [], zones: [], stores: [] },
  ]);
});

test('a change that removes a journey still selects it', async () => {
  const repo = impactRepo({ dir: 'tools/app/journeys' });
  repo.remove('tools/app/journeys/first.md');
  writeFileSync(join(repo.root, 'packages/pkg-a/src/new.ts'), 'export {};\n');
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => j.id), ['first', 'third']);
  assert.deepEqual(selection.commands.map((c) => [c.command, c.journeys]), [['pnpm run prove', ['first']]]);
});

test('outside a repository, with changed paths given, no git command runs', async () => {
  const repo = impactRepo();
  const copy = join(tempDir('square2-impact-copy-'), 'tree');
  cpSync(repo.root, copy, { recursive: true });
  rmSync(join(copy, '.git'), { recursive: true, force: true });
  const trap = trapGit();
  const saved = process.env.PATH;
  process.env.PATH = trap.path;
  try {
    for (const root of [copy]) {
      const selection = await selectJourneys({ root, files: ['tools/app/x', './pylibs/lib-b/pyproject.toml'], today: TODAY });
      assert.equal(selection.all, false, selection.reasons.join('\n'));
      assert.deepEqual(selection.paths, ['pylibs/lib-b/pyproject.toml', 'tools/app/x']);
      assert.deepEqual(selection.journeys.map((j) => j.id), ['second', 'third']);
    }
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(existsSync(trap.marker), false);
  for (const bad of ['/etc/passwd', '../outside', '.', '']) {
    await assert.rejects(selectJourneys({ root: repo.root, files: [bad], today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
  }
  await assert.rejects(selectJourneys({ root: repo.root, today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
});

test('Two journeys, one command: the command runs once, through the runner, one at a time', async () => {
  const repo = impactRepo();
  const selection = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/index.ts', 'tools/app/x'], today: TODAY });
  assert.deepEqual(selection.journeys.map((j) => j.id), ALL);
  const twice = { ...selection, commands: [...selection.commands, { command: 'pnpm run broken', argv: ['pnpm', 'run', 'broken'], journeys: ['other'] }] };
  /** @type {{ argv: string[], cwd: string }[]} */
  const calls = [];
  let active = 0;
  let most = 0;
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    calls.push({ argv, cwd: opts.cwd });
    most = Math.max(most, ++active);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    active--;
    return argv[2] === 'broken' ? { code: 7, signal: null, stdout: '', stderr: `line one\nfailed at ${repo.root}/x\n` } : { code: 0, signal: null, stdout: '', stderr: '' };
  };
  /** @type {string[]} */
  const notices = [];
  const ran = await runSelected(twice, { run, concurrency: 1, notice: (l) => notices.push(l) });
  assert.deepEqual(calls.map((c) => [c.argv, c.cwd]), [[['pnpm', 'run', 'prove'], repo.root], [['pnpm', 'run', 'broken'], repo.root]]);
  assert.equal(most, 1);
  assert.equal(ran.failed, true);
  assert.deepEqual(ran.results.map((r) => [r.status, r.command, r.journeys]), [['PASS', 'pnpm run prove', ['first', 'second']], ['FAIL', 'pnpm run broken', ['other']]]);
  assert.deepEqual(notices.map((l) => l.replace(/\(\d+\.\ds\)/, '(Ns)')), ['PASS pnpm run prove (Ns): first, second', '  line one', '  failed at ./x', 'FAIL pnpm run broken (Ns): other']);
  await assert.rejects(runSelected(selection, { run: async () => { throw spawnError('ENOENT'); } }), (err) => err instanceof ToolError && err.code === 'S2-TOOL');
  await assert.rejects(runSelected(selection, { concurrency: 0 }), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
});

test('the lines hold no absolute path, are sorted and are the same on every run', async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'zz.txt'), '');
  writeFileSync(join(repo.root, 'aa.txt'), '');
  const first = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  const second = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  for (const opts of [{}, { explain: true }, { json: true }]) {
    const lines = impactLines(first, opts);
    assert.deepEqual(lines, impactLines(second, opts));
    for (const line of lines) assert.ok(!line.includes(repo.root) && !line.includes(tmpdir()), line);
  }
  assert.deepEqual(impactLines(first), ALL);
  assert.deepEqual(first.reasons, ['aa.txt lies outside every unit', 'zz.txt lies outside every unit']);
  const doc = JSON.parse(/** @type {string} */ (impactLines(first, { json: true })[0]));
  assert.deepEqual(Object.keys(doc), ['all', 'reasons', 'paths', 'journeys', 'commands']);
  assert.equal(doc.all, true);
  assert.deepEqual(doc.commands, [{ command: 'pnpm run prove', journeys: ['first', 'second'] }]);
});
