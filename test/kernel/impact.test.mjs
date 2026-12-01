import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { resolveBase } from '../../src/base/git.mjs';
import { changedPaths, chooseJourneys, impactLines, runSelected, selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, declarations, impactRepo, page } from '../support/impact-fixture.mjs';
import { cleanup } from '../support/model-fixture.mjs';
import { missingAny } from '../support/repo-fixture.mjs';

after(cleanup);

/**
 * @param {Promise<unknown>} work
 * @param {RegExp} message
 */
async function rejectsModel(work, message) {
  await assert.rejects(work, (err) => err instanceof ToolError && err.code === 'S2-MODEL' && message.test(err.message));
}

/**
 * @param {{ root: string }} repo
 * @param {string[]} files
 */
function select(repo, files) {
  return selectJourneys({ root: repo.root, files, today: TODAY });
}

test('impact selects direct and store-writer journeys, lists planned work, and falls back for each unknown path (P12)', async () => {
  const repo = impactRepo();
  const { sides, journeys } = await declarations(repo);
  const ids = (/** @type {string[]} */ paths) => chooseJourneys({ sides, journeys, paths }).journeys.map((j) => j.id);
  const paths = ['packages/pkg-a/src/new.ts', 'packages/pkg-a/src/index.ts', 'tools/app/x', 'unmapped'];
  assert.deepEqual(ids([]), []);
  assert.deepEqual(ids([/** @type {string} */ (paths[0])]), ['first']);
  assert.deepEqual(ids([/** @type {string} */ (paths[1])]), ['first', 'second']);
  assert.deepEqual(ids([/** @type {string} */ (paths[2])]), ['third']);
  assert.deepEqual(ids(['pylibs/lib-b/pyproject.toml']), ['second']);
  assert.deepEqual(ids(['journeys/second.md']), ['first', 'second', 'third']);
  assert.deepEqual(ids([/** @type {string} */ (paths[3])]), ['first', 'second', 'third']);
  const third = chooseJourneys({ sides, journeys, paths: ['tools/app/x'] }).journeys[0];
  assert.equal(third?.status, 'planned');
  for (let mask = 0; mask < 2 ** paths.length; mask++) {
    const subset = paths.filter((_, i) => mask & (1 << i));
    for (const path of paths) assert.ok(ids(subset).every((id) => ids([...subset, path]).includes(id)));
    assert.deepEqual(ids(subset), ids([...subset].reverse()));
  }
});

test('impact compares both sides of renames and includes staged, unstaged and untracked paths', async () => {
  const repo = impactRepo();
  renameSync(join(repo.root, 'tools/app/run.mjs'), join(repo.root, 'tools/app/new name.mjs'));
  repo.git(['add', 'tools/app']);
  appendFileSync(join(repo.root, 'gen/items.mjs'), 'change');
  writeFileSync(join(repo.root, 'file\nname'), '');
  const head = /** @type {string} */ (await resolveBase(repo.root, { base: 'HEAD' }));
  assert.deepEqual(await changedPaths(repo.root, head), ['file\nname', 'gen/items.mjs', 'tools/app/new name.mjs', 'tools/app/run.mjs']);
  await assert.rejects(changedPaths(repo.root, '--all'));
  const all = await selectJourneys({ root: repo.root, base: '--all', today: TODAY });
  assert.equal(all.all, true);
  assert.deepEqual(all.reasons, ['the base "--all" does not name a commit']);
  const lines = impactLines(await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY }), { explain: true });
  assert.ok(lines.includes('all journeys: "file\\nname" lies outside every unit'), lines.join('\n'));
});

test('impact runs a shared script once, skips planned scripts and reports an active failure', { skip: missingAny('pnpm') }, async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'unknown'), '');
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  assert.equal(selection.all, true);
  assert.deepEqual(selection.commands.map((c) => [c.command, c.journeys]), [['pnpm run prove', ['first', 'second']]]);
  assert.ok(impactLines(selection, { explain: true }).some((l) => l.startsWith('third (planned, not run)')));
  await assert.rejects(runSelected(selection, { kind: 'live' }), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
  assert.equal(existsSync(join(repo.root, 'proof.log')), false);
  /** @type {string[]} */
  const notices = [];
  const ran = await runSelected(selection, { notice: (l) => notices.push(l) });
  assert.equal(ran.failed, false, notices.join('\n'));
  assert.deepEqual(ran.results.map((r) => [r.status, r.command, r.journeys]), [['PASS', 'pnpm run prove', ['first', 'second']]]);
  assert.match(/** @type {string} */ (notices.at(-1)), /^PASS pnpm run prove \(\d+\.\ds\): first, second$/);
  assert.deepEqual(repo.git(['ls-files', '--others', '--exclude-standard']).split('\n'), ['proof.log', 'unknown']);
  const { size } = statSync(join(repo.root, 'proof.log'));
  assert.equal(size, 4);
  writeFileSync(join(repo.root, 'journeys/first.md'), page(['packages/pkg-a/**']).replace('hermetic: prove', 'hermetic: broken'));
  const again = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  /** @type {string[]} */
  const lines = [];
  const failed = await runSelected(again, { notice: (l) => lines.push(l) });
  assert.equal(failed.failed, true);
  assert.ok(lines.some((l) => /^FAIL pnpm run broken \(\d+\.\ds\): first$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^PASS pnpm run prove \(\d+\.\ds\): first, second$/.test(l)), lines.join('\n'));
  assert.equal(statSync(join(repo.root, 'proof.log')).size, size + 4);
});

test('journey validation names malformed sources, missing scripts, unknown references and unmatched covers', async () => {
  const repo = impactRepo();
  for (const bad of [
    page(['absent/**']), page(['pylibs/**']).replace('hermetic: prove', 'hermetic: absent'),
    page(['pylibs/**']).replace('## Gotchas', '```\n## Gotchas\n```'),
    page(['pylibs/**'], 'zones: ["absent"]\n'), page(['pylibs/**'], 'consumes: ["absent"]\n'),
    page([]), page(['pylibs/**'], 'live: none\n'), page(['pylibs/**']).replace('live: none\n', ''),
    page(['pylibs/**']).replace('hermetic: prove\n', ''),
  ]) {
    writeFileSync(join(repo.root, 'journeys/first.md'), bad);
    await rejectsModel(select(repo, ['tools/app/x']), /journeys\/first\.md/);
  }
});

test('an existing live-only script is refused before any command runs', async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'journeys/first.md'), /** @type {string} */ (repo.files['journeys/first.md']).replace('hermetic: prove', 'hermetic: prove:live'));
  await rejectsModel(select(repo, ['tools/app/x']), /journeys\/first\.md.*prove:live.*journeyPolicy\.hermetic/);
  await rejectsModel(selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY }), /journeys\/first\.md.*prove:live/);
  assert.equal(existsSync(join(repo.root, 'proof.log')), false);
});

test('each owner runs all its local and external tests, even when another journey covers a missing test', async () => {
  const repo = impactRepo();
  writeFileSync(join(repo.root, 'journeys/second.md'), /** @type {string} */ (repo.files['journeys/second.md']).replace('hermetic: prove', 'hermetic: broken'));
  repo.editArch((a) => {
    const unitA = a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a');
    unitA.tests = ['pylibs/lib-b/checks/*.spec'];
    a.journeys.hermetic_tests.prove = ['packages/**/*.spec'];
  });
  await rejectsModel(select(repo, ['tools/app/x']), /first\.md.*unit-pkg-a.*prove.*lib-b\.spec/);
  repo.editArch((a) => { a.journeys.hermetic_tests.prove.push('pylibs/**/*.spec'); });
  assert.deepEqual((await select(repo, ['tools/app/x'])).journeys.map((j) => j.id), ['third']);
  mkdirSync(join(repo.root, 'packages/pkg-a/new'));
  writeFileSync(join(repo.root, 'packages/pkg-a/new/test.spec'), '');
  repo.editArch((a) => { a.journeys.hermetic_tests.prove = ['**/checks/*.spec']; });
  await rejectsModel(select(repo, ['tools/app/x']), /first\.md.*unit-pkg-a.*prove.*new\/test\.spec/);
  repo.editArch((a) => { delete a.journeys.hermetic_tests.prove; });
  await rejectsModel(select(repo, ['tools/app/x']), /first\.md.*prove.*hermetic_tests/);
});

test('the consumers of a shared unit must run its tests together', async () => {
  const repo = impactRepo();
  repo.editArch((a) => {
    a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').tests = ['pylibs/lib-b/checks/*.spec'];
    a.journeys.hermetic_tests.prove = ['packages/**/*.spec'];
  });
  const first = /** @type {string} */ (repo.files['journeys/first.md']).replace('units:', 'consumes:');
  const second = /** @type {string} */ (repo.files['journeys/second.md']).replace('hermetic: prove', 'hermetic: broken');
  writeFileSync(join(repo.root, 'journeys/first.md'), first);
  writeFileSync(join(repo.root, 'journeys/second.md'), second);
  await rejectsModel(select(repo, ['tools/app/x']), /unit-pkg-a.*first\/prove.*lib-b\.spec/);
  writeFileSync(join(repo.root, 'journeys/second.md'), second.replace('units:', 'consumes: ["unit-pkg-a"]\nunits:'));
  assert.deepEqual((await select(repo, ['tools/app/x'])).journeys.map((j) => j.id), ['third']);
  const selection = await select(repo, ['packages/pkg-a/src/new.ts']);
  assert.equal(selection.all, true);
  assert.deepEqual(selection.reasons, ['packages/pkg-a/src/new.ts affects unit unit-pkg-a, which no journey owns']);
});

test('every Markdown journey except README.md is read, and a malformed one is named', async () => {
  const repo = impactRepo();
  for (const [file, body, problem] of [
    ['journeys/OAuth-callback.md', '# Incomplete\n', 'missing front matter'],
    ['journeys/42-callback.md', page(['pylibs/**']).replace('## Driving it', '## Other'), 'missing heading'],
  ]) {
    writeFileSync(join(repo.root, file), body);
    await assert.rejects(select(repo, ['tools/app/x']), (err) => err instanceof ToolError && err.message.includes(file) && err.message.includes(problem));
    unlinkSync(join(repo.root, file));
  }
  for (const name of ['first', 'second', 'third']) unlinkSync(join(repo.root, 'journeys', `${name}.md`));
  await rejectsModel(select(repo, ['tools/app/x']), /journeys: no journey files/);
  writeFileSync(join(repo.root, 'journeys/Callback]|(v2.md'), page(['pylibs/**'], 'units: ["unit-lib-b"]\n'));
  const selection = await select(repo, ['pylibs/lib-b/x.py']);
  assert.deepEqual(impactLines(selection), ['Callback]|(v2']);
  assert.deepEqual(JSON.parse(/** @type {string} */ (impactLines(selection, { json: true })[0])).journeys.map((/** @type {any} */ j) => j.file), ['journeys/Callback]|(v2.md']);
});

test('the journey reader takes a quoted command or an owner question as the live value', async () => {
  const repo = impactRepo();
  const values = [
    'curl -H "Authorization: Bearer ${TOKEN:?}" "$URL"',
    { status: 'needs-owner-input', question: 'Which release contains the harness?' },
  ];
  for (const value of values) {
    writeFileSync(join(repo.root, 'journeys/first.md'), /** @type {string} */ (repo.files['journeys/first.md']).replace('live: none', `live: ${JSON.stringify(value)}`));
    assert.deepEqual((await select(repo, ['packages/pkg-a/src/new.ts'])).journeys.map((j) => j.id), ['first']);
  }
  for (const invalid of [
    values[0], '{"status":"needs-owner-input"}',
    '{"status":"incorrect","status":"needs-owner-input","question":"Which release?"}',
  ]) {
    writeFileSync(join(repo.root, 'journeys/first.md'), /** @type {string} */ (repo.files['journeys/first.md']).replace('live: none', `live: ${invalid}`));
    await rejectsModel(select(repo, ['packages/pkg-a/src/new.ts']), /journeys\/first\.md/);
  }
});

test('the declarations of the base keep a lost, downgraded, replaced or narrowed journey in the selection', async () => {
  const repo = impactRepo({
    dir: 'tools/app/journeys',
    edit: (m) => {
      m.architecture.journeys.hermetic_tests.broken = ['**/*.spec'];
      m.files['tools/app/journeys/first.md'] = page(['packages/pkg-a/**', 'tools/app/run.mjs'], 'consumes: ["unit-lib-b"]\nunits: ["unit-pkg-a"]\n');
    },
  });
  const first = 'tools/app/journeys/first.md';
  const before = /** @type {string} */ (repo.files[first]);
  /** @param {string | null} source */
  const proof = async (source) => {
    if (source === null) unlinkSync(join(repo.root, first));
    else writeFileSync(join(repo.root, first), source);
    const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
    assert.equal(selection.all, false, selection.reasons.join('\n'));
    assert.deepEqual(selection.journeys.map((j) => j.id), [...selection.journeys.map((j) => j.id)].sort());
    return selection;
  };
  writeFileSync(join(repo.root, 'tools/app/run.mjs'), 'export const x = 1;\n');
  const active = await proof(before);
  assert.equal(active.journeys.find((j) => j.id === 'first')?.status, 'active');
  const downgraded = await proof(before.replace('active', 'planned'));
  assert.equal(downgraded.journeys.find((j) => j.id === 'first')?.status, 'active');
  const replaced = await proof(before.replace('hermetic: prove', 'hermetic: broken'));
  assert.deepEqual(replaced.journeys.find((j) => j.id === 'first')?.hermetic, ['broken', 'prove']);
  assert.deepEqual(replaced.commands.map((c) => c.command), ['pnpm run broken', 'pnpm run prove']);
  const narrowed = await proof(before.replace(',"tools/app/run.mjs"', ''));
  assert.ok(narrowed.journeys.find((j) => j.id === 'first')?.reasons.includes('tools/app/run.mjs matches covers tools/app/run.mjs'));
  const lost = await proof(null);
  assert.deepEqual(lost.journeys.map((j) => j.id), ['first', 'third']);
  assert.deepEqual(lost.journeys.find((j) => j.id === 'first')?.hermetic, ['prove']);
});
