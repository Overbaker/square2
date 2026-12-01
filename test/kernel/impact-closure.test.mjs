import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { listFiles } from '../../src/base/git.mjs';
import { run as realRun } from '../../src/base/process.mjs';
import { chooseJourneys, workspaceDependents } from '../../src/kernel/impact.mjs';
import { fakeTools, stub, withoutToolWorkspaces } from '../support/impact-fixture.mjs';
import { LAYOUT, cleanup } from '../support/model-fixture.mjs';
import { archRepo, missingAny, unit } from '../support/repo-fixture.mjs';

after(cleanup);

/** @param {any[]} list */
const byId = (list) => list.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/**
 * A repository in which unit-mid (packages/mid) is a member of the pnpm and of the uv workspace:
 * mid depends on pkg-a (pnpm) and on lib-b (uv); last depends on mid (pnpm); two on mid (uv).
 * @returns {ReturnType<typeof archRepo>}
 */
function bridgeRepo() {
  return archRepo((m) => {
    m.architecture.units.push(
      unit('unit-mid', 'packages/mid', { member_of: ['pnpm', 'uv'] }),
      unit('unit-last', 'packages/last', { member_of: ['pnpm'] }),
      unit('unit-two', 'pylibs/two', { kind: 'python-package', language: 'py', member_of: ['uv'] }),
    );
    byId(m.architecture.units);
    m.files['pyproject.toml'] = m.files['pyproject.toml'].replace('members = ["pylibs/*"]', 'members = ["pylibs/*", "packages/mid"]');
    Object.assign(m.files, {
      'packages/mid/package.json': `${JSON.stringify({ name: 'mid', dependencies: { 'pkg-a': 'workspace:*' } })}\n`,
      'packages/mid/pyproject.toml': '[project]\nname = "mid"\nversion = "0"\ndependencies = ["lib-b>=0"]\n',
      'packages/last/package.json': `${JSON.stringify({ name: 'last', dependencies: { mid: 'workspace:*' } })}\n`,
      'pylibs/two/pyproject.toml': '[project]\nname = "two"\nversion = "0"\ndependencies = ["mid>=0"]\n',
    });
  });
}

const BRIDGE_JOURNEYS = [
  stub('j-a', ['unit-pkg-a']), stub('j-b', ['unit-lib-b']), stub('j-mid', ['unit-mid']),
  stub('j-last', ['unit-last']), stub('j-two', ['unit-two']), stub('j-app', ['unit-app']),
];

/**
 * @param {ReturnType<typeof archRepo>} repo
 * @param {import('../../src/base/process.mjs').Run} run
 */
async function bridgeSelections(repo, run) {
  const files = await listFiles(repo.root);
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const path of ['packages/pkg-a/src/index.ts', 'pylibs/lib-b/pyproject.toml']) {
    const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files, paths: [path], run });
    assert.ok(graph);
    const chosen = chooseJourneys({ sides: [repo.arch], journeys: byId([...BRIDGE_JOURNEYS]), paths: [path], dependents: graph });
    assert.equal(chosen.all, false, chosen.reasons.join('\n'));
    out[path] = chosen.journeys.map((j) => j.id).sort();
  }
  return out;
}

const BRIDGE_EXPECTED = {
  'packages/pkg-a/src/index.ts': ['j-a', 'j-last', 'j-mid', 'j-two'],
  'pylibs/lib-b/pyproject.toml': ['j-b', 'j-last', 'j-mid', 'j-two'],
};

test('the dependents close over a unit that is a member of a pnpm and a uv workspace, in both directions (real tools)', { skip: missingAny('pnpm', 'uv') }, async () => {
  assert.deepEqual(await bridgeSelections(bridgeRepo(), realRun), BRIDGE_EXPECTED);
});

test('the dependents close over a unit that is a member of a pnpm and a uv workspace, in both directions (fakes)', async () => {
  const repo = bridgeRepo();
  /** @type {string[][]} */
  const calls = [];
  const run = fakeTools(repo.root, {
    pnpm: { '.': { members: ['packages/last', 'packages/mid', 'packages/pkg-a'], deps: { 'packages/mid': ['packages/pkg-a'], 'packages/last': ['packages/mid'] } } },
    uv: { '.': { members: ['packages/mid', 'pylibs/lib-b', 'pylibs/two'], packages: [
      { path: 'packages/mid', name: 'mid', dependencies: ['lib-b'] },
      { path: 'pylibs/lib-b', name: 'lib-b', dependencies: [] },
      { path: 'pylibs/two', name: 'two', dependencies: ['mid'] },
    ] } },
  }, calls);
  assert.deepEqual(await bridgeSelections(repo, run), BRIDGE_EXPECTED);
  const listings = calls.filter((argv) => (argv[0] === 'pnpm' && !argv.includes('--filter')) || argv.includes('workspace'));
  assert.equal(listings.length, 4, 'each workspace is listed once for each selection');
});

/**
 * @param {(m: any) => void} edit
 * @returns {ReturnType<typeof archRepo>}
 */
function bareRepo(edit) {
  return archRepo((m) => {
    withoutToolWorkspaces(m.architecture);
    edit(m);
    byId(m.architecture.workspaces);
    byId(m.architecture.units);
  });
}

/**
 * @param {ReturnType<typeof archRepo>} repo
 * @param {import('../../src/base/process.mjs').Run} run
 * @param {import('../../src/kernel/impact.mjs').Declared[]} journeys
 * @param {string} path
 */
async function chooseFor(repo, run, journeys, path) {
  /** @type {Map<string, Set<string>>} */
  const memberChanges = new Map();
  const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files: await listFiles(repo.root), paths: [path], run, memberChanges });
  assert.ok(graph);
  return chooseJourneys({ sides: [repo.arch], journeys: byId([...journeys]), paths: [path], dependents: graph, memberChanges });
}

const why = (/** @type {string} */ w) => ({ why: w, decided_by: LAYOUT });

test('a lock, workspace, .npmrc or package.json file of a pnpm workspace with a root unit affects every member', async () => {
  const repo = bareRepo((m) => {
    m.architecture.workspaces.push({ id: 'web', kind: 'pnpm', dir: 'web', root: 'unit', ...why('web') });
    m.architecture.units.push(unit('unit-web', 'web', { member_of: ['web'] }), unit('unit-web-a', 'web/packages/a', { member_of: ['web'] }), unit('unit-web-b', 'web/packages/b', { member_of: ['web'] }));
    Object.assign(m.files, {
      'web/package.json': '{"name":"web","private":true}\n',
      'web/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'web/packages/a/package.json': '{"name":"a"}\n',
      'web/packages/b/package.json': '{"name":"b","dependencies":{"a":"workspace:*"}}\n',
    });
  });
  const run = fakeTools(repo.root, { pnpm: { web: { members: ['web/packages/a', 'web/packages/b'], deps: { 'web/packages/b': ['web/packages/a'] } } } });
  const journeys = [stub('j-web', ['unit-web']), stub('j-a', ['unit-web-a']), stub('j-b', ['unit-web-b']), stub('j-app', ['unit-app'])];
  for (const path of ['web/pnpm-lock.yaml', 'web/pnpm-workspace.yaml', 'web/.npmrc', 'web/package.json']) {
    const chosen = await chooseFor(repo, run, journeys, path);
    assert.equal(chosen.all, false, chosen.reasons.join('\n'));
    assert.deepEqual(chosen.journeys.map((j) => j.id), ['j-a', 'j-b', 'j-web'], path);
    assert.ok(chosen.journeys.find((j) => j.id === 'j-a')?.reasons.includes(`${path} changes the workspace of unit unit-web-a`));
  }
  const member = await chooseFor(repo, run, journeys, 'web/packages/b/x.ts');
  assert.deepEqual(member.journeys.map((j) => j.id), ['j-b']);
});

test('the lock file of a uv workspace affects every member', async () => {
  const repo = bareRepo((m) => {
    m.architecture.workspaces.push({ id: 'py', kind: 'uv', dir: 'py', root: 'unit', ...why('py') });
    m.architecture.units.push(unit('unit-py', 'py', { kind: 'python-package', language: 'py', member_of: ['py'] }), unit('unit-py-a', 'py/libs/a', { kind: 'python-package', language: 'py', member_of: ['py'] }));
    Object.assign(m.files, {
      'py/pyproject.toml': '[project]\nname = "py"\nversion = "0"\n\n[tool.uv.workspace]\nmembers = ["libs/*"]\n',
      'py/libs/a/pyproject.toml': '[project]\nname = "a"\nversion = "0"\n',
    });
  });
  const run = fakeTools(repo.root, { uv: { py: { members: ['py/libs/a'], packages: [{ path: 'py', name: 'py', dependencies: [] }, { path: 'py/libs/a', name: 'a', dependencies: [] }] } } });
  const journeys = [stub('j-py', ['unit-py']), stub('j-a', ['unit-py-a']), stub('j-app', ['unit-app'])];
  const chosen = await chooseFor(repo, run, journeys, 'py/uv.lock');
  assert.equal(chosen.all, false, chosen.reasons.join('\n'));
  assert.deepEqual(chosen.journeys.map((j) => j.id), ['j-a', 'j-py']);
});

test('a file of a workspace whose root is an aggregator inside another unit affects every member', async () => {
  const repo = bareRepo((m) => {
    m.architecture.workspaces.push({ id: 'ws', kind: 'pnpm', dir: 'tools/app', root: 'aggregator', ...why('ws') });
    m.architecture.units.push(unit('unit-x', 'tools/app/packages/x', { member_of: ['ws'] }));
    Object.assign(m.files, {
      'tools/app/package.json': '{"name":"app","private":true}\n',
      'tools/app/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'tools/app/packages/x/package.json': '{"name":"x"}\n',
    });
  });
  const run = fakeTools(repo.root, { pnpm: { 'tools/app': { members: ['tools/app/packages/x'] } } });
  const journeys = [stub('j-app', ['unit-app']), stub('j-x', ['unit-x'])];
  const chosen = await chooseFor(repo, run, journeys, 'tools/app/pnpm-lock.yaml');
  assert.equal(chosen.all, false, chosen.reasons.join('\n'));
  assert.deepEqual(chosen.journeys.map((j) => j.id), ['j-app', 'j-x']);
  const own = await chooseFor(repo, run, journeys, 'tools/app/run.mjs');
  assert.deepEqual(own.journeys.map((j) => j.id), ['j-app', 'j-x']);
});

test('the lock file of a pnpm workspace with a root unit reaches the members with the real pnpm', { skip: missingAny('pnpm') }, async () => {
  const repo = bareRepo((m) => {
    m.architecture.workspaces.push({ id: 'web', kind: 'pnpm', dir: 'web', root: 'unit', ...why('web') });
    m.architecture.units.push(unit('unit-web', 'web', { member_of: ['web'] }), unit('unit-web-a', 'web/packages/a', { member_of: ['web'] }));
    Object.assign(m.files, {
      'web/package.json': '{"name":"web","private":true}\n',
      'web/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'web/packages/a/package.json': '{"name":"a"}\n',
    });
  });
  const chosen = await chooseFor(repo, realRun, [stub('j-web', ['unit-web']), stub('j-a', ['unit-web-a']), stub('j-app', ['unit-app'])], 'web/pnpm-lock.yaml');
  assert.equal(chosen.all, false, chosen.reasons.join('\n'));
  assert.deepEqual(chosen.journeys.map((j) => j.id), ['j-a', 'j-web']);
});
