import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listFiles } from '../../src/base/git.mjs';
import { run as realRun } from '../../src/base/process.mjs';
import { chooseJourneys, selectJourneys, workspaceDependents } from '../../src/kernel/impact.mjs';
import { TODAY, fakePnpm, fakeTools, impactRepo, page, stub, withoutToolWorkspaces } from '../support/impact-fixture.mjs';
import { LAYOUT, cleanup } from '../support/model-fixture.mjs';
import { archRepo, missingAny, unit } from '../support/repo-fixture.mjs';

after(cleanup);

/** @param {any[]} list */
const byId = (list) => list.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const why = (/** @type {string} */ w) => ({ why: w, decided_by: LAYOUT });

/** @returns {ReturnType<typeof impactRepo>} a committed repository in which middle depends on pkg-a, with a journey for each */
function middleRepo() {
  return impactRepo({
    workspaces: ['pnpm'],
    edit: (m) => {
      m.architecture.units.push(unit('unit-middle', 'packages/middle', { member_of: ['pnpm'] }));
      byId(m.architecture.units);
      Object.assign(m.files, {
        'packages/middle/package.json': `${JSON.stringify({ name: 'middle', dependencies: { 'pkg-a': 'workspace:*' } })}\n`,
        'packages/middle/checks/middle.spec': '',
        'journeys/fourth.md': page(['packages/middle/**'], 'units: ["unit-middle"]\n'),
      });
    },
  });
}

/**
 * Add, in the work tree only, the unit sub inside the member pkg-a, with its journey fifth.
 * @param {ReturnType<typeof impactRepo>} repo
 */
function addInnerUnit(repo) {
  mkdirSync(join(repo.root, 'packages/pkg-a/sub'));
  writeFileSync(join(repo.root, 'packages/pkg-a/sub/sub.spec'), '');
  writeFileSync(join(repo.root, 'journeys/fifth.md'), page(['packages/pkg-a/sub/**'], 'units: ["unit-sub"]\n'));
  repo.editArch((a) => {
    a.units.push(unit('unit-sub', 'packages/pkg-a/sub'));
    byId(a.units);
  });
}

const INNER = ['packages/pkg-a/sub/x.ts'];

test('a unit that the work tree adds inside a member keeps the member of the base affected in its workspace (fake)', async () => {
  const repo = middleRepo();
  addInnerUnit(repo);
  const run = fakePnpm(repo.root, ['packages/middle', 'packages/pkg-a'], (target) => (target === 'packages/pkg-a' ? ['packages/pkg-a', 'packages/middle'] : [target]));
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: INNER, today: TODAY, run });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => j.id), ['fifth', 'first', 'fourth']);
});

test('a unit that the work tree adds inside a member keeps the member of the base affected in its workspace (real pnpm)', { skip: missingAny('pnpm') }, async () => {
  const repo = middleRepo();
  addInnerUnit(repo);
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: INNER, today: TODAY, run: realRun });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => j.id), ['fifth', 'first', 'fourth']);
});

test('a file of a workspace on the side of the base affects every member when the work tree puts a unit there', async () => {
  const repo = archRepo((m) => {
    withoutToolWorkspaces(m.architecture);
    m.architecture.workspaces.push({ id: 'web', kind: 'pnpm', dir: 'web', root: 'unit', ...why('web') });
    m.architecture.units.push(unit('unit-web', 'web', { member_of: ['web'] }), unit('unit-web-a', 'web/packages/a', { member_of: ['web'] }));
    byId(m.architecture.workspaces);
    byId(m.architecture.units);
    Object.assign(m.files, {
      'web/package.json': '{"name":"web","private":true}\n',
      'web/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'web/packages/a/package.json': '{"name":"a"}\n',
    });
  });
  const base = /** @type {any} */ (repo.arch);
  const candidate = structuredClone(base);
  candidate.units.push({ ...unit('unit-web-config', 'web/config') });
  byId(candidate.units);
  const run = fakeTools(repo.root, { pnpm: { web: { members: ['web/packages/a'] } } });
  /** @type {Map<string, Set<string>>} */
  const memberChanges = new Map();
  const paths = ['web/config/.npmrc'];
  const graph = await workspaceDependents({ root: repo.root, architecture: candidate, files: await listFiles(repo.root), paths, run, memberChanges, sides: [base, candidate] });
  assert.ok(graph);
  assert.deepEqual([...(memberChanges.get('web/config/.npmrc') ?? [])].sort(), ['unit-web', 'unit-web-a']);
  const journeys = byId([stub('j-web', ['unit-web']), stub('j-a', ['unit-web-a']), stub('j-config', ['unit-web-config'])]);
  const chosen = chooseJourneys({ sides: [base, candidate], journeys, paths, dependents: graph, memberChanges });
  assert.equal(chosen.all, false, chosen.reasons.join('\n'));
  assert.deepEqual(chosen.journeys.map((j) => j.id), ['j-a', 'j-config', 'j-web']);
});

/**
 * @param {number} count
 * @returns {ReturnType<typeof archRepo>} a pnpm workspace in chain with the root unit chain and members c0 to c<count-1>, each depending on the one before
 */
function chainRepo(count) {
  return archRepo((m) => {
    withoutToolWorkspaces(m.architecture);
    m.architecture.workspaces.push({ id: 'chain', kind: 'pnpm', dir: 'chain', root: 'unit', ...why('chain') });
    m.architecture.units.push(unit('unit-chain', 'chain', { member_of: ['chain'] }));
    Object.assign(m.files, { 'chain/package.json': '{"name":"chain","private":true}\n', 'chain/pnpm-workspace.yaml': 'packages:\n  - packages/*\n' });
    for (let i = 0; i < count; i++) {
      m.architecture.units.push(unit(`unit-c${i}`, `chain/packages/c${i}`, { member_of: ['chain'] }));
      m.files[`chain/packages/c${i}/package.json`] = `${JSON.stringify({ name: `c${i}`, dependencies: i ? { [`c${i - 1}`]: 'workspace:*' } : {} })}\n`;
    }
    byId(m.architecture.workspaces);
    byId(m.architecture.units);
  });
}

test('a chain of ten pnpm members starts pnpm twice, and a lock file once', async () => {
  const repo = chainRepo(10);
  const members = Array.from({ length: 10 }, (_, i) => `chain/packages/c${i}`);
  /** @type {Record<string, string[]>} */
  const deps = {};
  for (let i = 1; i < 10; i++) deps[`chain/packages/c${i}`] = [`chain/packages/c${i - 1}`];
  const journeys = byId([stub('j-chain', ['unit-chain']), ...members.map((_, i) => stub(`j-c${i}`, [`unit-c${i}`])), stub('j-app', ['unit-app'])]);
  const all = byId([...journeys]).map((j) => j.id).filter((id) => id !== 'j-app');
  const files = await listFiles(repo.root);
  for (const [path, starts, expected] of /** @type {Array<[string, number, string[]]>} */ ([
    ['chain/packages/c0/x.ts', 2, all.filter((id) => id !== 'j-chain')],
    ['chain/pnpm-lock.yaml', 1, all],
  ])) {
    /** @type {string[][]} */
    const calls = [];
    const run = fakeTools(repo.root, { pnpm: { chain: { members, deps } } }, calls);
    /** @type {Map<string, Set<string>>} */
    const memberChanges = new Map();
    const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files, paths: [path], run, memberChanges });
    const chosen = chooseJourneys({ sides: [repo.arch], journeys, paths: [path], dependents: graph, memberChanges });
    assert.equal(chosen.all, false, chosen.reasons.join('\n'));
    assert.deepEqual(chosen.journeys.map((j) => j.id), expected, path);
    assert.equal(calls.length, starts, `${path}: ${calls.map((c) => c.join(' ')).join('\n')}`);
  }
});

test('a uv workspace starts uv twice and Python once for a member, and only the listing for its lock file', async () => {
  const repo = archRepo((m) => {
    withoutToolWorkspaces(m.architecture);
    m.architecture.workspaces.push({ id: 'py', kind: 'uv', dir: 'py', root: 'unit', ...why('py') });
    m.architecture.units.push(
      unit('unit-py', 'py', { kind: 'python-package', language: 'py', member_of: ['py'] }),
      unit('unit-py-a', 'py/libs/a', { kind: 'python-package', language: 'py', member_of: ['py'] }),
      unit('unit-py-b', 'py/libs/b', { kind: 'python-package', language: 'py', member_of: ['py'] }),
    );
    byId(m.architecture.workspaces);
    byId(m.architecture.units);
    Object.assign(m.files, {
      'py/pyproject.toml': '[project]\nname = "py"\nversion = "0"\n\n[tool.uv.workspace]\nmembers = ["libs/*"]\n',
      'py/libs/a/pyproject.toml': '[project]\nname = "a"\nversion = "0"\n',
      'py/libs/b/pyproject.toml': '[project]\nname = "b"\nversion = "0"\ndependencies = ["a"]\n',
    });
  });
  const spec = { uv: { py: { members: ['py/libs/a', 'py/libs/b'], packages: [
    { path: 'py', name: 'py', dependencies: [] },
    { path: 'py/libs/a', name: 'a', dependencies: [] },
    { path: 'py/libs/b', name: 'b', dependencies: ['a'] },
  ] } } };
  const journeys = byId([stub('j-py', ['unit-py']), stub('j-a', ['unit-py-a']), stub('j-b', ['unit-py-b']), stub('j-app', ['unit-app'])]);
  const files = await listFiles(repo.root);
  for (const [path, starts, expected] of /** @type {Array<[string, number, string[]]>} */ ([
    ['py/libs/a/x.py', 3, ['j-a', 'j-b']],
    ['py/uv.lock', 1, ['j-a', 'j-b', 'j-py']],
  ])) {
    /** @type {string[][]} */
    const calls = [];
    /** @type {Map<string, Set<string>>} */
    const memberChanges = new Map();
    const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files, paths: [path], run: fakeTools(repo.root, spec, calls), memberChanges });
    const chosen = chooseJourneys({ sides: [repo.arch], journeys, paths: [path], dependents: graph, memberChanges });
    assert.deepEqual(chosen.journeys.map((j) => j.id), expected, path);
    assert.equal(calls.length, starts, `${path}: ${calls.map((c) => c.join(' ')).join('\n')}`);
  }
});
