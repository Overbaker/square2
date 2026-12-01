import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { listIndex } from '../../src/base/git.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { replayPath } from '../../src/checks/builtin/ledger.mjs';
import { ReplayError, replay } from '../../src/learn/replay.mjs';
import { parseJson, canonicalProblem } from '../../src/model/evidence.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { proofContext, replayProblem } from '../../src/model/proof.mjs';
import { EXTERNAL_ID } from '../support/model-fixture.mjs';
import { ENGINE_ID, TODAY, VIOLATION, cleanup, headDay, historyRepo, preAdoptionRepo, treeState } from '../support/learn-fixture.mjs';

after(cleanup);

/**
 * @param {() => Promise<unknown>} work
 * @returns {Promise<ToolError>}
 */
async function toolError(work) {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err instanceof Error ? err.stack : String(err)}`);
    return err;
  }
  assert.fail('expected a ToolError');
}

test('fires on the commit and not on its parent; the work tree, the index and .square2 stay untouched', async () => {
  const { repo, c0, c1 } = historyRepo();
  repo.put('src/app.ts', 'export const app = 2;\n');
  repo.git(['reset', '-q']);
  repo.put('docs/staged.md', 'staged\n');
  const before = treeState(repo.root);
  const { guardrail, results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.deepEqual(treeState(repo.root), before);
  assert.equal(guardrail, ENGINE_ID);
  assert.equal(results.length, 1);
  const [r] = results;
  assert.deepEqual(r?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
  assert.equal(r?.newly, true);
  assert.deepEqual(r?.findings, ["[S2-NO-VENDOR] src/b.ts:1 matches from 'vendor' — Instead: import the port in src/ports instead"]);
  const text = /** @type {string} */ (r?.text);
  assert.equal(canonicalProblem(text, parseJson(text).doc), null);
  assert.ok(!text.includes(tmpdir()), 'no temporary directory in the report');
});

test('the report proves the catch: replayProblem of the model layer accepts it once it is tracked', async () => {
  const { repo, c1 } = historyRepo();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1.slice(0, 12), today: TODAY });
  repo.put(replayPath(ENGINE_ID), /** @type {string} */ (results[0]?.text));
  const ctx = proofContext(repo.root, { index: await listIndex(repo.root), anchors: [] });
  assert.equal(await replayProblem(ctx, ENGINE_ID, replayPath(ENGINE_ID), c1), null);
});

test('a violation that the parent already has does not fire newly', async () => {
  const { repo, c1, c2 } = historyRepo();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: 'HEAD', today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c2, fires: true }, parent: { sha: c1, fires: true } });
  assert.equal(results[0]?.newly, false);
});

test('a root commit is replayed with "parent": { "sha": null, "fires": false }', async () => {
  const { repo, c0 } = historyRepo();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c0, today: TODAY });
  assert.deepEqual(results[0]?.report.parent, { sha: null, fires: false });
  assert.equal(results[0]?.report.commit.fires, false);
  assert.match(/** @type {string} */ (results[0]?.text), /"parent": \{\n {4}"sha": null,\n {4}"fires": false\n {2}\}/);
});

test('since: one report for every commit of the history of HEAD in that time, oldest first', async () => {
  const { repo, c0, c1, c2 } = historyRepo();
  const before = treeState(repo.root);
  const today = headDay(repo.root);
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, since: 2, today });
  assert.deepEqual(results.map((r) => [r.report.commit.sha, r.newly]), [[c0, false], [c1, true], [c2, false]]);
  assert.deepEqual(treeState(repo.root), before);
  const old = await replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: '2001-01-01' });
  assert.deepEqual(old.results, []);
});

test('a commit before the model is replayed under the policy of the repository', async () => {
  const { root, c0, c1 } = preAdoptionRepo();
  const { results } = await replay({ root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
});

test('errors: unknown guardrail, a commit that does not resolve, both or neither mode; no worktree is left', async () => {
  const { repo } = historyRepo();
  const unknown = await toolError(() => replay({ root: repo.root, guardrail: 'S2-NOPE-X', commit: 'HEAD', today: TODAY }));
  assert.equal(unknown.code, 'S2-USAGE');
  assert.match(unknown.message, /S2-NOPE-X/);
  assert.equal((await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: 'deadbeef', today: TODAY }))).code, 'S2-HISTORY');
  assert.equal((await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: 'HEAD', since: 3, today: TODAY }))).code, 'S2-USAGE');
  assert.equal((await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, today: TODAY }))).code, 'S2-USAGE');
  assert.equal((await toolError(() => replay({ root: repo.root, commit: 'HEAD', today: TODAY }))).code, 'S2-USAGE');
  assert.equal((await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, fixtures: '.', commit: 'HEAD', today: TODAY }))).code, 'S2-USAGE');
  assert.equal((await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, since: 0, today: TODAY }))).code, 'S2-USAGE');
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('a guardrail that the pipeline does not judge is a ReplayError with its lines, never "does not fire"', async () => {
  const { repo, c1 } = historyRepo();
  const before = treeState(repo.root);
  const err = await toolError(() => replay({ root: repo.root, guardrail: EXTERNAL_ID, commit: c1, today: TODAY }));
  assert.ok(err instanceof ReplayError);
  assert.equal(err.code, 'S2-USAGE');
  assert.ok(err.lines.some((l) => l.startsWith('[S2-USAGE] --only') && l.includes(EXTERNAL_ID)), err.lines.join('\n'));
  assert.deepEqual(treeState(repo.root), before, 'the worktree is removed after the error');
});

test('a model that the commit breaks is a ReplayError; no line names the temporary directory', async () => {
  const { repo } = historyRepo();
  repo.put('.square2/architecture.json', '{ not json');
  const broken = repo.commit('break the model');
  repo.remove('.square2/architecture.json');
  repo.commit('repair the model');
  repo.put('src/c.ts', VIOLATION);
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: broken, today: TODAY }));
  assert.ok(err instanceof ReplayError);
  assert.equal(err.code, 'S2-MODEL');
  assert.ok(err.lines.some((l) => l.includes('.square2/architecture.json')), err.lines.join('\n'));
  for (const line of [err.line, ...err.lines]) assert.ok(!line.includes(tmpdir()), line);
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
  assert.deepEqual((await loadModel(repo.root, { today: TODAY })).guardrails.map((g) => g.id).includes(ENGINE_ID), true);
});
