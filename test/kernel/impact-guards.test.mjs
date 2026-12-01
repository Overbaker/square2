import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { SECRET_LINE, runSelected, selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, fakePnpm, fakeTools, impactRepo } from '../support/impact-fixture.mjs';
import { cleanup, git, tempDir } from '../support/model-fixture.mjs';
import { unit } from '../support/repo-fixture.mjs';

after(cleanup);

const ALL = ['first', 'second', 'third'];
const DIFFER = 'the work tree does not declare the pnpm and uv workspaces of the base with the same member units';

/**
 * @param {Promise<unknown>} work
 * @param {string} code
 * @param {string} needle
 */
async function rejectsWith(work, code, needle) {
  await assert.rejects(work, (err) => err instanceof ToolError && err.code === code && err.message.includes(needle));
}

test('a changed path with U+0000 or a last segment "." is refused', async () => {
  const repo = impactRepo();
  await rejectsWith(selectJourneys({ root: repo.root, files: ['tools/app/a\u0000b'], today: TODAY }), 'S2-USAGE', 'U+0000');
  for (const path of ['packages/pkg-a/.', 'packages/gone/.', 'x/./.']) {
    await rejectsWith(selectJourneys({ root: repo.root, files: [path], today: TODAY }), 'S2-USAGE', 'names a directory');
  }
});

test('a tracked directory that is deleted on disk is refused as a changed path', async () => {
  const repo = impactRepo();
  rmSync(join(repo.root, 'packages/pkg-a/checks'), { recursive: true, force: true });
  for (const options of [{}, { base: 'HEAD' }]) {
    await rejectsWith(selectJourneys({ root: repo.root, files: ['packages/pkg-a/checks'], today: TODAY, ...options }), 'S2-USAGE', 'names a directory');
  }
});

test('a script with an empty or blank text is not defined', async () => {
  for (const text of ['', '   ']) {
    const repo = impactRepo();
    const pkg = JSON.parse(readFileSync(join(repo.root, 'package.json'), 'utf8'));
    pkg.scripts.verify = pkg.scripts.prove;
    pkg.scripts.prove = text;
    pkg.journeyPolicy.hermetic = ['verify', 'broken'];
    writeFileSync(join(repo.root, 'package.json'), `${JSON.stringify(pkg)}\n`);
    for (const name of ['first', 'second']) {
      const file = join(repo.root, `journeys/${name}.md`);
      writeFileSync(file, readFileSync(file, 'utf8').replace('hermetic: prove', 'hermetic: verify'));
    }
    repo.editArch((a) => { a.journeys.hermetic_tests = { verify: a.journeys.hermetic_tests.prove, broken: a.journeys.hermetic_tests.broken }; });
    /** @type {string[]} */
    const notices = [];
    const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a/src/new.ts'], today: TODAY, notice: (l) => notices.push(l) });
    assert.deepEqual(selection.commands.map((c) => c.command), ['pnpm run verify']);
    assert.deepEqual(notices, ['journey first: the script "prove" is not defined in package.json of the work tree, so it does not run']);
  }
});

test('the root is replaced also after file://', async () => {
  /** @type {string[]} */
  const notices = [];
  const selection = {
    root: '/repo/root', all: false, reasons: [], paths: ['a/b'],
    journeys: [{ id: 'j-a', file: 'journeys/j-a.md', status: /** @type {const} */ ('active'), hermetic: ['a'], reasons: [] }],
    commands: [{ command: 'pnpm run a', argv: ['pnpm', 'run', 'a'], journeys: ['j-a'] }],
  };
  await runSelected(selection, { run: async () => ({ code: 1, signal: null, stdout: '', stderr: '    at main (file:///repo/root/src/x.mjs:1:2)\n' }), notice: (l) => notices.push(l) });
  assert.equal(notices[0], '      at main (file://./src/x.mjs:1:2)');
  assert.ok(!notices.some((l) => l.includes('/repo/root')));
});

test('the last line of a failed workspace tool goes out through the secret filter and the cut', async () => {
  const repo = impactRepo({
    workspaces: ['pnpm'],
    edit: (m) => {
      m.architecture.units.push(unit('unit-other', 'packages/other', { member_of: ['pnpm'] }));
      m.architecture.units.sort((/** @type {any} */ x, /** @type {any} */ y) => (x.id < y.id ? -1 : 1));
      m.files['packages/other/package.json'] = '{"name":"other"}\n';
    },
  });
  const members = ['packages/other', 'packages/pkg-a'];
  for (const [stderr, check] of /** @type {Array<[string, (lines: string[]) => boolean]>} */ ([
    [`token ${'ghp_'}abcdefghijklmnopqrstuvwxyz0123456789\n`, (lines) => lines.some((l) => l.includes(SECRET_LINE)) && !lines.some((l) => l.includes('ghp_'))],
    [`${'y'.repeat(5000)}\n`, (lines) => lines.every((l) => l.length < 1000) && lines.some((l) => l.endsWith('...'))],
  ])) {
    /** @type {string[]} */
    const notices = [];
    const selection = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/new.ts'], today: TODAY, run: fakePnpm(repo.root, members, () => ({ code: 1, signal: null, stdout: '', stderr })), notice: (l) => notices.push(l) });
    assert.equal(selection.all, true);
    assert.ok(check(notices), notices.join('\n'));
  }
});

test('with a base in a shallow clone a root below the top level is refused', async () => {
  const repo = impactRepo();
  repo.put('tools/app/more.mjs', 'export {};\n');
  repo.commit('second');
  const holder = tempDir('square2-impact-clone-');
  const clone = join(holder, 'clone');
  git(tempDir('square2-impact-cwd-'), ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone]);
  await rejectsWith(selectJourneys({ root: join(clone, 'packages'), base: 'HEAD', today: TODAY }), 'S2-MODEL', 'top level');
});

test('a workspace of the base whose member units, kind, directory or root the work tree changes selects all journeys', async () => {
  /** @type {Array<[string, (a: any) => void]>} */
  const edits = [
    ['member units', (a) => { a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').member_of = ['tsc']; }],
    ['kind', (a) => { a.workspaces.find((/** @type {any} */ w) => w.id === 'pnpm').kind = 'uv'; }],
    ['directory', (a) => { a.workspaces.find((/** @type {any} */ w) => w.id === 'pnpm').dir = 'packages'; }],
    ['root', (a) => { a.workspaces.find((/** @type {any} */ w) => w.id === 'pnpm').root = 'unit'; }],
  ];
  for (const [what, edit] of edits) {
    const repo = impactRepo({ workspaces: ['pnpm'] });
    repo.editArch(edit);
    /** @type {string[][]} */
    const calls = [];
    const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a/src/new.ts'], today: TODAY, run: fakePnpm(repo.root, ['packages/pkg-a'], undefined, calls) });
    assert.equal(selection.all, true, what);
    assert.ok(selection.reasons.includes(DIFFER), `${what}: ${selection.reasons.join('\n')}`);
    assert.deepEqual(selection.journeys.map((j) => j.id), ALL);
    assert.deepEqual(calls, []);
  }
});

test('a workspace that only the work tree adds is no doubt', async () => {
  const repo = impactRepo({ workspaces: ['pnpm'] });
  writeFileSync(join(repo.root, 'tools/app/package.json'), '{"name":"app","private":true}\n');
  writeFileSync(join(repo.root, 'tools/app/pnpm-workspace.yaml'), 'packages: []\n');
  repo.editArch((a) => {
    a.workspaces.push({ id: 'extra', kind: 'pnpm', dir: 'tools/app', root: 'aggregator', why: 'extra', decided_by: a.workspaces[0].decided_by });
    a.workspaces.sort((/** @type {any} */ x, /** @type {any} */ y) => (x.id < y.id ? -1 : 1));
  });
  /** @type {string[][]} */
  const calls = [];
  const run = fakeTools(repo.root, { pnpm: { '.': { members: ['packages/pkg-a'] }, 'tools/app': { members: [] } } }, calls);
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a/src/new.ts'], today: TODAY, run });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => j.id), ['first']);
  assert.equal(calls.length, 2);
});
