import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFrom } from '../../src/cli/review-cmd.mjs';
import { validateCandidate } from '../../src/learn/candidate.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { cleanup, reviewRepo } from '../support/review-repo.mjs';

after(cleanup);

const BORN = 'c'.repeat(40);

/** @param {string} state */
function record(state) {
  return {
    id: 'S2-NO-RETRY-HACK',
    kind: 'engine',
    state,
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'team-core',
    law: 'Retry loops have a bound.',
    proof: { kind: 'failure', commit: BORN, replay: '.square2/replay/S2-NO-RETRY-HACK.json' },
    check: { engine: 'pattern', options: { pattern: 'while \\(true\\)' } },
    scope: ['src/**'],
    instead: 'bound the retry loop',
  };
}

test('Candidate in observe: validation rejects it and the message says that a candidate must be proposed', () => {
  const r = validateCandidate(record('observe'), { commit: BORN });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.problems.some((p) => p.includes('"proposed"')), JSON.stringify(r));
  assert.equal(validateCandidate(record('proposed'), { commit: BORN }).ok, true);
});

test('Candidate in observe: the review drops it under the message that names proposed and replays nothing', async () => {
  const repo = reviewRepo();
  const model = await loadModel(repo.root, { today: '2026-11-20' });
  assert.deepEqual(model.diagnostics, []);
  const issue = { number: 3, key: 'k', title: 'retry hack', failure_case: 'f', path: 'src/a.ts', line: 1, enclosing_symbol: '<file>', born_from: BORN };
  const answer = (/** @type {string} */ state) => JSON.stringify({ guardrail: record(state), fixtures: { bad: [{ path: 'src/a.ts', content: 'while (true) {}\n' }], good: [{ path: 'src/a.ts', content: 'for (;;) break;\n' }] }, rationale: 'r' });
  let replays = 0;
  const out = await candidatesFrom({
    context: { language: 'en', candidate_prompts: [{ issue, file: 'c.md' }] },
    analysis: /** @type {any} */ ({ candidates: [{ issue: 3, answer: answer('observe') }] }),
    root: repo.root,
    model,
    replay: /** @type {any} */ (async () => { replays++; throw new Error('no replay expected'); }),
  });
  assert.deepEqual(out.posted, []);
  assert.deepEqual(out.dropped, { 'a candidate must be in state "proposed", not "observe"': 1 });
  assert.equal(replays, 0);
});
