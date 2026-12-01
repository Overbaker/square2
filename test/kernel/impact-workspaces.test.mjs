import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, fakePnpm, impactRepo, page } from '../support/impact-fixture.mjs';
import { LAYOUT, cleanup, tempDir } from '../support/model-fixture.mjs';
import { missingAny, unit } from '../support/repo-fixture.mjs';

after(cleanup);

/** @returns {ReturnType<typeof impactRepo>} a repository with a pnpm workspace in web whose root is the unit web */
function webRepo() {
  return impactRepo({
    workspaces: ['web'],
    edit: (m) => {
      m.architecture.workspaces.push({ id: 'web', kind: 'pnpm', dir: 'web', root: 'unit', why: 'the web workspace', decided_by: LAYOUT });
      m.architecture.workspaces.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : 1));
      m.architecture.units.push(unit('unit-web', 'web', { member_of: ['web'] }), unit('unit-web-a', 'web/packages/a', { member_of: ['web'] }));
      m.architecture.units.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : 1));
      Object.assign(m.files, {
        'web/package.json': `${JSON.stringify({ name: 'web', private: true, dependencies: { a: 'workspace:*' } })}\n`,
        'web/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'web/index.ts': 'export {};\n',
        'web/checks/web.spec': '',
        'web/packages/a/package.json': `${JSON.stringify({ name: 'a' })}\n`,
        'web/packages/a/a.spec': '',
        'journeys/site.md': page(['web/index.ts'], 'units: ["unit-web"]\n'),
        'journeys/widget.md': page(['web/packages/a/**'], 'units: ["unit-web-a"]\n'),
      });
    },
  });
}

test('the root of a pnpm workspace with root "unit" is a member, a dependent, and its change reaches every member', { skip: missingAny('pnpm') }, async () => {
  const repo = webRepo();
  const member = await selectJourneys({ root: repo.root, files: ['web/packages/a/x.ts'], today: TODAY });
  assert.equal(member.all, false, member.reasons.join('\n'));
  assert.deepEqual(member.journeys.map((j) => [j.id, j.reasons]), [
    ['site', ['web/packages/a/x.ts changes unit unit-web-a, on which unit unit-web depends']],
    ['widget', ['web/packages/a/x.ts changes unit unit-web-a', 'web/packages/a/x.ts matches covers web/packages/a/**']],
  ]);
  const rootUnit = await selectJourneys({ root: repo.root, files: ['web/index.ts'], today: TODAY });
  assert.equal(rootUnit.all, false, rootUnit.reasons.join('\n'));
  assert.deepEqual(rootUnit.journeys.map((j) => j.id), ['site', 'widget']);
});

test('the root unit of a workspace is a dependent also with a fake pnpm', async () => {
  const repo = webRepo();
  const run = fakePnpm(repo.root, ['web/packages/a'], (target) => (target === 'web' ? ['web'] : ['web', target]));
  const member = await selectJourneys({ root: repo.root, files: ['web/packages/a/x.ts'], today: TODAY, run });
  assert.deepEqual(member.journeys.map((j) => j.id), ['site', 'widget']);
  const rootUnit = await selectJourneys({ root: repo.root, files: ['web/index.ts'], today: TODAY, run });
  assert.equal(rootUnit.all, false, rootUnit.reasons.join('\n'));
  assert.deepEqual(rootUnit.journeys.map((j) => j.id), ['site', 'widget']);
});

test('every workspace is listed: an undeclared member inside another unit selects all, also without a changed path in that workspace', async () => {
  const repo = impactRepo({ workspaces: ['pnpm'], edit: (m) => { m.files['tools/app/package.json'] = '{"name":"app"}\n'; } });
  /** @type {string[][]} */
  const calls = [];
  const declared = await selectJourneys({ root: repo.root, files: ['pylibs/lib-b/x.py'], today: TODAY, run: fakePnpm(repo.root, ['packages/pkg-a'], undefined, calls) });
  assert.equal(declared.all, false);
  assert.deepEqual(declared.journeys.map((j) => j.id), ['second']);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0]?.includes('--filter'));
  const undeclared = await selectJourneys({ root: repo.root, files: ['pylibs/lib-b/x.py'], today: TODAY, run: fakePnpm(repo.root, ['packages/pkg-a', 'tools/app']) });
  assert.equal(undeclared.all, true);
  assert.deepEqual(undeclared.reasons, ['the members of a workspace differ from the units that the architecture declares for it']);
  assert.deepEqual(undeclared.journeys.map((j) => j.id), ['first', 'second', 'third']);
});

test('the dependents question: an error of the code is thrown, a failure of pnpm is a doubt', async () => {
  const repo = impactRepo({
    workspaces: ['pnpm'],
    edit: (m) => {
      m.architecture.units.push(unit('unit-other', 'packages/other', { member_of: ['pnpm'] }));
      m.architecture.units.sort((/** @type {any} */ x, /** @type {any} */ y) => (x.id < y.id ? -1 : 1));
      m.files['packages/other/package.json'] = '{"name":"other"}\n';
    },
  });
  const members = ['packages/other', 'packages/pkg-a'];
  const files = ['packages/pkg-a/src/new.ts'];
  const typeError = new TypeError('a bug in the runner');
  await assert.rejects(selectJourneys({ root: repo.root, files, today: TODAY, run: fakePnpm(repo.root, members, () => typeError) }), (err) => err === typeError);
  const plain = await selectJourneys({ root: repo.root, files, today: TODAY, run: fakePnpm(repo.root, members) });
  assert.equal(plain.all, false);
  assert.deepEqual(plain.journeys.map((j) => j.id), ['first']);
  for (const answer of [
    { code: 1, signal: null, stdout: '[]', stderr: 'ERR_PNPM_SOMETHING\n' },
    { code: 0, signal: null, stdout: 'not json', stderr: '' },
    /** @type {string[]} */ ([]),
    ['packages/other'],
  ]) {
    /** @type {string[]} */
    const notices = [];
    const selection = await selectJourneys({ root: repo.root, files, today: TODAY, run: fakePnpm(repo.root, members, () => answer), notice: (l) => notices.push(l) });
    assert.equal(selection.all, true, JSON.stringify(answer));
    assert.deepEqual(selection.journeys.map((j) => j.id), ['first', 'second', 'third']);
  }
  const missingSelf = await selectJourneys({ root: repo.root, files, today: TODAY, run: fakePnpm(repo.root, members, () => []) });
  assert.deepEqual(missingSelf.reasons, ['a workspace tool failed, so the dependents of the changed units are unknown']);
  const failed = await selectJourneys({ root: repo.root, files, today: TODAY, run: fakePnpm(repo.root, members, () => ({ code: 1, signal: null, stdout: JSON.stringify([{ path: join(repo.root, 'packages/pkg-a') }]), stderr: '' })) });
  assert.deepEqual(failed.reasons, ['a workspace tool failed, so the dependents of the changed units are unknown']);
});

test('no temporary directory is left behind', async () => {
  const repo = impactRepo({ workspaces: ['pnpm'] });
  writeFileSync(join(repo.root, 'packages/pkg-a/src/new.ts'), 'export {};\n');
  const temp = join(tempDir('square2-impact-tmp-'), 'tmp');
  mkdirSync(temp);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY, run: fakePnpm(repo.root, ['packages/pkg-a']) });
    assert.equal(selection.all, false, selection.reasons.join('\n'));
    assert.deepEqual(selection.journeys.map((j) => j.id), ['first']);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
  assert.deepEqual(readdirSync(temp), []);
});
