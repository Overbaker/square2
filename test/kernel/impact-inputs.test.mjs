import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, appendFileSync, chmodSync, constants, cpSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, fakePnpm, impactRepo } from '../support/impact-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const ALL = ['first', 'second', 'third'];

/**
 * @param {Promise<unknown>} work
 * @param {string} code
 * @param {string} needle
 */
async function rejectsWith(work, code, needle) {
  await assert.rejects(work, (err) => err instanceof ToolError && err.code === code && err.message.includes(needle));
}

test('a changed path that names a directory is refused; a deleted file is allowed', async () => {
  const repo = impactRepo();
  const copy = join(tempDir('square2-impact-copy-'), 'tree');
  cpSync(repo.root, copy, { recursive: true });
  rmSync(join(copy, '.git'), { recursive: true, force: true });
  for (const root of [repo.root, copy]) {
    for (const dir of ['packages/pkg-a', 'packages/pkg-a/', 'packages/pkg-a/src', 'tools/app/']) {
      await rejectsWith(selectJourneys({ root, files: [dir], today: TODAY }), 'S2-USAGE', 'names a directory');
    }
    const gone = await selectJourneys({ root, files: ['packages/pkg-a/src/gone.ts'], today: TODAY });
    assert.deepEqual(gone.journeys.map((j) => j.id), ['first']);
  }
  await rejectsWith(selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a'], today: TODAY }), 'S2-USAGE', 'names a directory');
});

test('a pnpm workspace of the base that the work tree does not declare selects all journeys', async () => {
  const removed = impactRepo({ workspaces: ['pnpm'] });
  unlinkSync(join(removed.root, '.square2/architecture.json'));
  const files = ['packages/pkg-a/src/new.ts'];
  const run = fakePnpm(removed.root, ['packages/pkg-a']);
  const gone = await selectJourneys({ root: removed.root, base: 'HEAD', files, today: TODAY, run });
  assert.equal(gone.all, true);
  assert.deepEqual(gone.reasons, ['the work tree does not declare the pnpm and uv workspaces of the base with the same member units']);
  assert.deepEqual(gone.journeys.map((j) => j.id), ALL);
  const narrowed = impactRepo({ workspaces: ['pnpm'] });
  narrowed.editArch((a) => {
    a.workspaces = a.workspaces.filter((/** @type {any} */ w) => w.id !== 'pnpm');
    for (const u of a.units) if (u.member_of) u.member_of = u.member_of.filter((/** @type {string} */ id) => id !== 'pnpm');
  });
  const without = await selectJourneys({ root: narrowed.root, base: 'HEAD', files, today: TODAY, run: fakePnpm(narrowed.root, ['packages/pkg-a']) });
  assert.equal(without.all, true);
  assert.ok(without.reasons.includes('the work tree does not declare the pnpm and uv workspaces of the base with the same member units'));
  const same = impactRepo({ workspaces: ['pnpm'] });
  const kept = await selectJourneys({ root: same.root, base: 'HEAD', files, today: TODAY, run: fakePnpm(same.root, ['packages/pkg-a']) });
  assert.equal(kept.all, false, kept.reasons.join('\n'));
});

test('a script that the work tree no longer defines gets a notice and no command', async () => {
  const repo = impactRepo();
  const pkg = JSON.parse(readFileSync(join(repo.root, 'package.json'), 'utf8'));
  pkg.scripts.verify = pkg.scripts.prove;
  delete pkg.scripts.prove;
  pkg.journeyPolicy.hermetic = ['verify', 'broken'];
  writeFileSync(join(repo.root, 'package.json'), `${JSON.stringify(pkg)}\n`);
  for (const name of ['first', 'second']) {
    const file = join(repo.root, `journeys/${name}.md`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('hermetic: prove', 'hermetic: verify'));
  }
  repo.editArch((a) => {
    a.journeys.hermetic_tests = { verify: a.journeys.hermetic_tests.prove, broken: a.journeys.hermetic_tests.broken };
  });
  /** @type {string[]} */
  const notices = [];
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', files: ['packages/pkg-a/src/new.ts'], today: TODAY, notice: (l) => notices.push(l) });
  assert.equal(selection.all, false, selection.reasons.join('\n'));
  assert.deepEqual(selection.journeys.map((j) => [j.id, j.hermetic]), [['first', ['prove', 'verify']]]);
  assert.deepEqual(selection.commands.map((c) => [c.command, c.journeys]), [['pnpm run verify', ['first']]]);
  assert.deepEqual(notices, ['journey first: the script "prove" is not defined in package.json of the work tree, so it does not run']);
});

test('a root below the top level of a work tree is refused in both modes', async () => {
  const repo = impactRepo();
  const below = join(repo.root, 'packages');
  await rejectsWith(selectJourneys({ root: below, files: ['pkg-a/src/x.ts'], today: TODAY }), 'S2-MODEL', 'top level');
  await assert.rejects(selectJourneys({ root: below, base: 'HEAD', today: TODAY }), (err) => err instanceof ToolError && err.code === 'S2-MODEL');
});

test('a model file that git does not list is refused with the changed paths given', async () => {
  const repo = impactRepo();
  appendFileSync(join(repo.root, '.git/info/exclude'), '.square2/review.json\n');
  writeFileSync(join(repo.root, '.square2/review.json'), '{}\n');
  await rejectsWith(selectJourneys({ root: repo.root, files: ['tools/app/x'], today: TODAY }), 'S2-MODEL', 'ignored by git');
});

test('when git cannot tell whether the clone is shallow, that is the one reason and all journeys are selected', { skip: process.platform === 'win32' ? 'the trap is a shell script' : false }, async () => {
  const repo = impactRepo();
  const realGit = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, 'git')).find((p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(realGit);
  const dir = join(tempDir('square2-impact-trap-'), 'bin');
  mkdirSync(dir);
  writeFileSync(join(dir, 'git'), `#!/bin/sh\ncase "$*" in *--is-shallow-repository*) kill -KILL $$ ;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(dir, 'git'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = [dir, saved ?? ''].join(delimiter);
  try {
    const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
    assert.equal(selection.all, true);
    assert.deepEqual(selection.reasons, ['git cannot tell whether the clone is shallow']);
    assert.deepEqual(selection.journeys.map((j) => j.id), ALL);
  } finally {
    process.env.PATH = saved;
  }
});

test('a changed path that ends with a slash is refused also when it does not exist', async () => {
  const repo = impactRepo();
  await rejectsWith(selectJourneys({ root: repo.root, files: ['packages/pkg-a/gone/'], today: TODAY }), 'S2-USAGE', 'names a directory');
});
