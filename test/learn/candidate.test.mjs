import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { tmpdir } from 'node:os';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { CANDIDATE_STATE, evaluateCandidate, validateCandidate } from '../../src/learn/candidate.mjs';
import { ReplayError, replay } from '../../src/learn/replay.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { createRepo } from '../support/model-fixture.mjs';
import { CANDIDATE_ID, TODAY, candidateFiles, candidateRecord, cleanup, historyRepo, treeState } from '../support/learn-fixture.mjs';

after(cleanup);

const SHA = (/** @type {string} */ c) => c.repeat(40);

test('scenario: Candidate in observe', () => {
  for (const state of ['observe', 'enforce', 'demoted', 'retired', undefined]) {
    const res = validateCandidate(candidateRecord({ state }));
    assert.equal(res.ok, false, String(state));
    if (!res.ok) assert.match(res.problems[0] ?? '', /a candidate must be in state "proposed"/, String(state));
  }
  assert.equal(CANDIDATE_STATE, 'proposed');
});

test('a candidate passes the schema of a guardrail and the record rules; text is read as JSON first', () => {
  const ok = validateCandidate(candidateRecord());
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(ok.guardrail.id, CANDIDATE_ID);
  assert.ok(validateCandidate(JSON.stringify(candidateRecord())).ok);
  /** @type {Array<[unknown, RegExp]>} */
  const refused = [
    ['not json', /no JSON/],
    [[candidateRecord()], /no JSON object/],
    [null, /no JSON object/],
    [candidateRecord({ enabled: false }), /\/enabled|not an allowed property/],
    [candidateRecord({ law: '' }), /law/],
    [candidateRecord({ id: 'ARCH-NO-EVAL' }), /prefix ARCH-/],
    [candidateRecord({ layer: 'review' }), /layer is gate/],
    [candidateRecord({ check: { engine: 'pattern', options: { pattern: '(a+)+' } } }), /nested quantifier/],
    [candidateRecord({ note: `token = ghp_${'a'.repeat(36)}` }), /looks like a secret/],
  ];
  for (const [value, message] of refused) {
    const res = validateCandidate(value);
    assert.equal(res.ok, false, JSON.stringify(value));
    if (!res.ok) assert.ok(res.problems.some((p) => message.test(p)), `${message}: ${res.problems.join(' | ')}`);
  }
});

test('scenario: Candidate from a temporary directory', async () => {
  const { repo, c0, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord());
  const before = treeState(repo.root);
  const ids = (await loadModel(repo.root, { today: TODAY })).guardrails.map((g) => g.id);
  const { guardrail, results } = await replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY });
  assert.deepEqual(treeState(repo.root), before, 'git status, the index and .square2 are unchanged');
  assert.deepEqual((await loadModel(repo.root, { today: TODAY })).guardrails.map((g) => g.id), ids, 'the model of the repository does not get the candidate');
  assert.equal(guardrail, CANDIDATE_ID);
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: CANDIDATE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
  assert.deepEqual(results[0]?.findings, ["[S2-NO-EVAL] src/b.ts:2 matches eval( — Instead: parse the value instead of evaluating it"]);
  assert.ok(!(results[0]?.text ?? '').includes(tmpdir()));
});

test('a candidate is judged with its own fixtures: a bad tree that does not fire is a ReplayError', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord(), { bad: { 'src/a.ts': 'export const a = 1;\n' } });
  try {
    await replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY });
    assert.fail('expected a ReplayError');
  } catch (e) {
    assert.ok(e instanceof ReplayError);
    assert.ok(e.lines.some((l) => l.includes(CANDIDATE_ID)), e.lines.join('\n'));
  }
  const withoutFixtures = candidateFiles(candidateRecord());
  await assert.rejects(replay({ root: repo.root, candidate: withoutFixtures.file, commit: c1, today: TODAY }), ReplayError, 'an engine candidate needs its fixtures');
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('a candidate file that holds no guardrail record is [S2-USAGE]', async () => {
  const { repo, c1 } = historyRepo();
  for (const record of ['{ not json', '[]', JSON.stringify({ ...candidateRecord(), kind: 'nope' })]) {
    const files = candidateFiles(record);
    await assert.rejects(replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY }), (/** @type {unknown} */ e) => e instanceof ToolError && e.code === 'S2-USAGE' && !e.line.includes(tmpdir()));
  }
});

test('evaluateCandidate posts a candidate that fires on the commit of its proof and not on its parent', async () => {
  const { repo, c1, c2 } = historyRepo();
  const proof = (/** @type {string} */ commit) => ({ kind: 'failure', commit, replay: `.square2/replay/${CANDIDATE_ID}.json` });
  const good = candidateFiles(candidateRecord({ proof: proof(c1) }));
  const posted = await evaluateCandidate({ root: repo.root, candidate: good.file, fixtures: good.fixtures, today: TODAY });
  assert.equal(posted.post, true, posted.lines.join('\n'));
  assert.deepEqual(posted.lines, [`candidate ${CANDIDATE_ID}: fires on ${c1.slice(0, 12)} and not on its parent`]);
  const later = await evaluateCandidate({ root: repo.root, candidate: good.file, fixtures: good.fixtures, commits: [c2], today: TODAY });
  assert.deepEqual([later.post, later.reason], [false, 'already fires on the parent']);
  const observe = candidateFiles(candidateRecord({ state: 'observe', proof: proof(c1) }));
  const refused = await evaluateCandidate({ root: repo.root, candidate: observe.file, fixtures: observe.fixtures, today: TODAY });
  assert.deepEqual([refused.post, refused.reason, refused.replays], [false, 'invalid candidate', []]);
  assert.match(refused.lines[0] ?? '', /proposed/);
  const none = candidateFiles(candidateRecord());
  assert.equal((await evaluateCandidate({ root: repo.root, candidate: none.file, fixtures: none.fixtures, today: TODAY })).reason, 'names no commit');
});

test('evaluateCandidate: a candidate is posted iff every replay fires on its commit and not on its parent', async () => {
  const born = createRepo();
  const { root } = born;
  const BORN = born.git(['rev-parse', 'HEAD']);
  const files = candidateFiles(candidateRecord({ proof: { kind: 'failure', commit: BORN, replay: `.square2/replay/${CANDIDATE_ID}.json` } }));
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.constantFrom(BORN, SHA('d')), fc.boolean(), async (fires, parentFires, sha, throws) => {
      /** @type {typeof replay} */
      const fake = async () => {
        if (throws) throw new ToolError('S2-TOOL', 'engine failed', 'run again');
        const report = /** @type {import('../../src/learn/replay.mjs').ReplayReport} */ ({ schema_version: 2, guardrail: CANDIDATE_ID, commit: { sha, fires }, parent: { sha: SHA('e'), fires: parentFires } });
        return { guardrail: CANDIDATE_ID, results: [{ report, text: '', newly: fires && !parentFires, findings: [] }] };
      };
      const res = await evaluateCandidate({ root, candidate: files.file, fixtures: files.fixtures, replay: fake });
      assert.equal(res.post, !throws && fires && !parentFires && sha === BORN, JSON.stringify({ fires, parentFires, sha, throws, reason: res.reason }));
    }),
    { numRuns: 100 },
  );
});

test('scenario: Old setting (held by the model layer: src/model/load.mjs with the review schema of schemas/model.v2.json)', async () => {
  const repo = createRepo((m) => {
    m.review = { schema_version: 2, escapes: { enabled: true } };
  });
  const model = await loadModel(repo.root, { today: TODAY });
  assert.ok(model.diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/review.json') && d.includes('escapes')), model.diagnostics.join('\n'));
});

test('evaluateCandidate: with the shortened commit id among the replayed commits, a candidate is posted iff the replay ran on the full commit, fired on it and not on its parent', async () => {
  const born = createRepo();
  const { root } = born;
  const BORN = born.git(['rev-parse', 'HEAD']);
  const files = candidateFiles(candidateRecord({ proof: { kind: 'failure', commit: BORN, replay: `.square2/replay/${CANDIDATE_ID}.json` } }));
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.constantFrom(BORN, BORN.slice(0, 12), SHA('d')), fc.boolean(), async (fires, parentFires, sha, throws) => {
      /** @type {typeof replay} */
      const fake = async () => {
        if (throws) throw new ToolError('S2-TOOL', 'engine failed', 'run again');
        const report = /** @type {import('../../src/learn/replay.mjs').ReplayReport} */ ({ schema_version: 2, guardrail: CANDIDATE_ID, commit: { sha, fires }, parent: { sha: SHA('e'), fires: parentFires } });
        return { guardrail: CANDIDATE_ID, results: [{ report, text: '', newly: fires && !parentFires, findings: [] }] };
      };
      const res = await evaluateCandidate({ root, candidate: files.file, fixtures: files.fixtures, replay: fake });
      assert.equal(res.post, !throws && fires && !parentFires && sha === BORN, JSON.stringify({ fires, parentFires, sha, throws, reason: res.reason }));
      if (!throws && sha === BORN.slice(0, 12)) assert.equal(res.reason, 'replay ran on another commit');
    }),
    { numRuns: 200 },
  );
});
