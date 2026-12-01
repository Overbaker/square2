import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listFiles } from '../../src/base/git.mjs';
import { run as realRun } from '../../src/base/process.mjs';
import { chooseJourneys, selectJourneys, workspaceDependents } from '../../src/kernel/impact.mjs';
import { TODAY, addDependents, impactRepo, page, stub } from '../support/impact-fixture.mjs';
import { cleanup } from '../support/model-fixture.mjs';
import { archRepo, missingAny } from '../support/repo-fixture.mjs';

after(cleanup);

test('impact follows transitive pnpm and uv workspace dependents and their journeys across runtimes', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo(addDependents);
  const paths = ['packages/pkg-a/src/index.ts', 'pylibs/lib-b/pyproject.toml'];
  const files = await listFiles(repo.root);
  const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files, paths, run: realRun });
  assert.ok(graph);
  const journeys = [
    stub('base', ['unit-pkg-a', 'unit-lib-b']),
    stub('ts-middle', ['unit-middle']),
    stub('ts-last', ['unit-last']),
    stub('py-middle', ['unit-py2']),
    stub('py-last', ['unit-py3']),
    stub('bridge', ['unit-app'], ['unit-last']),
    stub('unrelated', []),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  const ids = (/** @type {string} */ path) => chooseJourneys({ sides: [repo.arch], journeys, paths: [path], dependents: graph }).journeys.map((j) => j.id);
  assert.deepEqual(ids(/** @type {string} */ (paths[0])), ['base', 'bridge', 'ts-last', 'ts-middle']);
  assert.deepEqual(ids(/** @type {string} */ (paths[1])), ['base', 'py-last', 'py-middle']);
});

test('unowned files, units and downstream consumers select all even when a glob matches', () => {
  const repo = archRepo();
  const journeys = [stub('direct', ['unit-pkg-a']), stub('other', ['unit-app'])];
  journeys[0]?.covers.push('pylibs/**');
  const graph = new Map([['unit-pkg-a', new Set(['unit-lib-b'])]]);
  for (const path of ['docs/decisions.md', 'pylibs/lib-b/pyproject.toml', 'packages/pkg-a/src/index.ts']) {
    const chosen = chooseJourneys({ sides: [repo.arch], journeys, paths: [path], dependents: graph });
    assert.equal(chosen.all, true, path);
    assert.deepEqual(chosen.journeys.map((j) => j.id), ['direct', 'other'], path);
  }
});

test('a new workspace member without a unit selects all journeys', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.files['packages/new/package.json'] = '{"name":"unclassified","dependencies":{"pkg-a":"workspace:*"}}'; });
  const paths = ['packages/new/package.json', 'packages/pkg-a/src/index.ts'];
  const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files: await listFiles(repo.root), paths, run: realRun });
  assert.equal(graph, null);
  const journeys = [stub('alpha', ['unit-pkg-a']), stub('other', ['unit-app'])];
  for (const path of paths) assert.deepEqual(chooseJourneys({ sides: [repo.arch], journeys, paths: [path], dependents: graph }).journeys.map((j) => j.id), ['alpha', 'other'], path);
});

test('removing a declared workspace member keeps its previous consumers in the selection', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo();
  unlinkSync(join(repo.root, 'packages/pkg-a/package.json'));
  const paths = ['packages/pkg-a/package.json'];
  const graph = await workspaceDependents({ root: repo.root, architecture: /** @type {any} */ (repo.arch), files: await listFiles(repo.root), paths, run: realRun });
  assert.equal(graph, null);
  const journeys = [stub('former-member', ['unit-pkg-a']), stub('other', ['unit-app'])];
  const chosen = chooseJourneys({ sides: [repo.arch], journeys, paths, dependents: graph });
  assert.deepEqual(chosen.journeys.map((j) => j.id), ['former-member', 'other']);
  assert.deepEqual(chosen.reasons, ['the members of a workspace differ from the units that the architecture declares for it']);
});

test('Dependent unit: a change in a unit on which another depends selects the journeys of both', { skip: missingAny('pnpm') }, async () => {
  const repo = impactRepo({
    workspaces: ['pnpm'],
    edit: (m) => {
      addDependents(m);
      m.architecture.units = m.architecture.units.filter((/** @type {any} */ u) => !['unit-py2', 'unit-py3', 'unit-last'].includes(u.id));
      delete m.files['pylibs/two/pyproject.toml'];
      delete m.files['pylibs/three/pyproject.toml'];
      delete m.files['packages/last/package.json'];
      m.files['packages/middle/checks/middle.spec'] = '';
      m.files['journeys/fourth.md'] = page(['packages/middle/**'], 'units: ["unit-middle"]\n');
    },
  });
  /** @type {string[][]} */
  const calls = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    calls.push(argv);
    return realRun(argv, opts);
  };
  writeFileSync(join(repo.root, 'packages/pkg-a/src/new.ts'), 'export {};\n');
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY, run });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => [j.id, j.reasons]), [
    ['first', ['packages/pkg-a/src/new.ts changes unit unit-pkg-a', 'packages/pkg-a/src/new.ts matches covers packages/pkg-a/**']],
    ['fourth', ['packages/pkg-a/src/new.ts changes unit unit-pkg-a, on which unit unit-middle depends']],
  ]);
  const pnpm = calls.filter((argv) => argv[0] === 'pnpm');
  assert.ok(pnpm.length >= 1);
  for (const argv of pnpm) {
    for (const option of ['--config.ignore-pnpmfile=true', '--config.manage-package-manager-versions=false', '--config.offline=true']) assert.ok(argv.includes(option), argv.join(' '));
    assert.ok(argv.some((a) => a.startsWith('--config.store-dir=') && !a.startsWith(`--config.store-dir=${repo.root}`)), argv.join(' '));
    assert.ok(!argv.includes('install'));
  }
  const files = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/new.ts'], today: TODAY });
  assert.deepEqual(files.journeys.map((j) => j.id), ['first', 'fourth']);
});
