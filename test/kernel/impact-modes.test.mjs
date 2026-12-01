import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { selectJourneys } from '../../src/kernel/impact.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, impactRepo } from '../support/impact-fixture.mjs';
import { cleanup, git, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const ALL = ['first', 'second', 'third'];

test('a shallow clone whose model needs the history selects all journeys of the work tree', async () => {
  const repo = impactRepo();
  const first = repo.git(['rev-parse', 'HEAD']);
  repo.editArch((a) => { a.units.find((/** @type {any} */ u) => u.id === 'unit-app').failure_commit = first; });
  repo.commit('born from');
  const clone = join(tempDir('square2-impact-clone-'), 'clone');
  git(tempDir('square2-impact-cwd-'), ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone]);
  await assert.rejects(loadModel(clone, { today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-HISTORY');
  for (const options of [{ base: 'HEAD~1' }, { base: 'HEAD', files: ['tools/app/x'] }]) {
    const selection = await selectJourneys({ root: clone, today: TODAY, ...options });
    assert.equal(selection.all, true);
    assert.deepEqual(selection.reasons, ['the clone is shallow, so the base cannot be compared']);
    assert.deepEqual(selection.journeys.map((j) => j.id), ALL);
    assert.ok(!JSON.stringify(selection.journeys).includes(clone));
  }
});

test('a backslash is a character of a file name outside Windows: both modes select the same', { skip: process.platform === 'win32' ? 'a backslash separates paths on Windows' : false }, async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'tools\\app'), 'x\n');
  const byBase = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  const byFiles = await selectJourneys({ root: repo.root, files: ['tools\\app'], today: TODAY });
  assert.deepEqual(byBase.paths, ['tools\\app']);
  assert.deepEqual(byFiles.paths, byBase.paths);
  assert.equal(byFiles.all, true);
  assert.deepEqual(byFiles.reasons, byBase.reasons);
  assert.deepEqual(byFiles.journeys.map((j) => j.id), byBase.journeys.map((j) => j.id));
  const normal = await selectJourneys({ root: repo.root, files: ['./tools//app/./x'], today: TODAY });
  assert.deepEqual(normal.paths, ['tools/app/x']);
  assert.deepEqual(normal.journeys.map((j) => j.id), ['third']);
  for (const bad of ['tools/../x', '/x']) {
    await assert.rejects(selectJourneys({ root: repo.root, files: [bad], today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
  }
});

test('.square2 that is a link is refused with the changed paths given, also outside a repository', async () => {
  const repo = impactRepo();
  const outside = join(tempDir('square2-impact-outside-'), 'model');
  cpSync(join(repo.root, '.square2'), outside, { recursive: true });
  const copy = join(tempDir('square2-impact-copy-'), 'tree');
  cpSync(repo.root, copy, { recursive: true });
  rmSync(join(copy, '.git'), { recursive: true, force: true });
  for (const root of [repo.root, copy]) {
    rmSync(join(root, '.square2'), { recursive: true, force: true });
    symlinkSync(outside, join(root, '.square2'));
    await assert.rejects(selectJourneys({ root, files: ['tools/app/x'], today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-MODEL' && err.message.includes('.square2 is not a directory'));
  }
});

test('in a work tree the files come from git: ignored build output is no test file', async () => {
  const repo = impactRepo({ edit: (m) => { m.architecture.journeys.hermetic_tests.prove = ['packages/pkg-a/checks/*.spec', 'pylibs/**/*.spec']; } });
  mkdirSync(join(repo.root, 'packages/pkg-a/dist'));
  writeFileSync(join(repo.root, 'packages/pkg-a/dist/out.spec'), '');
  const byFiles = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/new.ts'], today: TODAY });
  assert.equal(byFiles.all, false);
  assert.deepEqual(byFiles.journeys.map((j) => j.id), ['first']);
  writeFileSync(join(repo.root, 'packages/pkg-a/src/new.ts'), 'export {};\n');
  const byBase = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  assert.deepEqual(byBase.journeys.map((j) => j.id), byFiles.journeys.map((j) => j.id));
  repo.git(['check-ignore', '-q', 'packages/pkg-a/dist/out.spec']);
});

test('with a base and changed paths the paths are the given ones and the base declarations count', async () => {
  const repo = impactRepo();
  unlinkSync(join(repo.root, 'journeys/first.md'));
  writeFileSync(join(repo.root, 'zz.txt'), '');
  const both = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a/src/new.ts'], today: TODAY });
  assert.deepEqual(both.paths, ['packages/pkg-a/src/new.ts']);
  assert.equal(both.all, false, both.reasons.join('\n'));
  assert.deepEqual(both.journeys.map((j) => j.id), ['first']);
  assert.deepEqual(both.commands.map((c) => [c.command, c.journeys]), [['pnpm run prove', ['first']]]);
  const filesOnly = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/src/new.ts'], today: TODAY });
  assert.deepEqual(filesOnly.journeys.map((j) => j.id), ['second', 'third']);
  assert.deepEqual(filesOnly.reasons, ['packages/pkg-a/src/new.ts affects unit unit-pkg-a, which no journey owns']);
  const doubt = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['unknown'], today: TODAY });
  assert.equal(doubt.all, true);
  assert.deepEqual(doubt.journeys.map((j) => j.id), ALL);
  const unresolved = await selectJourneys({ root: repo.root, base: 'no-such-ref', files: ['packages/pkg-a/src/new.ts'], today: TODAY });
  assert.deepEqual(unresolved.paths, ['packages/pkg-a/src/new.ts']);
  assert.equal(unresolved.all, true);
});
