import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { evaluateCandidate } from '../../src/learn/candidate.mjs';
import { MAX_FIXTURES_BYTES, MAX_FIXTURE_BYTES, readFixtures, replay } from '../../src/learn/replay.mjs';
import { CANDIDATE_ID, TODAY, candidateFiles, candidateRecord, cleanup, historyRepo, shallowCloneOf } from '../support/learn-fixture.mjs';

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

/** @param {string} commit */
const failure = (commit) => ({ kind: 'failure', commit, replay: `.square2/replay/${CANDIDATE_ID}.json` });

test('evaluateCandidate resolves the commit of the review before the validation', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const out = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: 'HEAD~1', today: TODAY });
  assert.equal(out.post, true, out.lines.join('\n'));
  assert.equal(out.replays[0]?.commit, c1);
  assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: '', today: TODAY }))).code, 'S2-USAGE');
  assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: 'f'.repeat(40), today: TODAY }))).code, 'S2-HISTORY');
});

test('evaluateCandidate in a shallow clone is [S2-HISTORY] at the start, with no path', async () => {
  const { repo, c2 } = historyRepo();
  const clone = shallowCloneOf(repo.root);
  const files = candidateFiles(candidateRecord({ proof: failure(c2) }));
  const err = await toolError(() => evaluateCandidate({ root: clone, candidate: files.file, fixtures: files.fixtures, today: TODAY }));
  assert.equal(err.code, 'S2-HISTORY');
  assert.ok(!err.line.includes(clone), err.line);
});

test('empty fixtures text is [S2-USAGE], never the current directory', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord());
  const err = await toolError(() => replay({ root: repo.root, candidate: files.file, fixtures: '', commit: c1, today: TODAY }));
  assert.equal(err.code, 'S2-USAGE');
  assert.match(err.message, /empty/);
  assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: '', today: TODAY }))).code, 'S2-USAGE');
});

test('a fixture file above 262,144 bytes, or fixtures above 1,048,576 bytes together, are a problem of the fixtures', async () => {
  const big = candidateFiles(candidateRecord(), { bad: { 'src/a.ts': `${'x'.repeat(MAX_FIXTURE_BYTES)}eval(1)\n` } });
  const one = readFixtures(big.fixtures, { strict: true, label: 'the fixtures' });
  assert.ok(one.problems.some((p) => p.includes(`more than ${MAX_FIXTURE_BYTES}`)), one.problems.join(' | '));
  const many = candidateFiles(candidateRecord());
  for (let i = 0; i < 5; i++) writeFileSync(join(many.fixtures, 'good', 'src', `f${i}.ts`), 'y'.repeat(MAX_FIXTURE_BYTES - 1));
  const all = readFixtures(many.fixtures, { strict: true, label: 'the fixtures' });
  assert.deepEqual(all.problems, [`the fixtures hold more than ${MAX_FIXTURES_BYTES} bytes together`]);
  const { repo, c1 } = historyRepo();
  const err = await toolError(() => replay({ root: repo.root, candidate: big.file, fixtures: big.fixtures, commit: c1, today: TODAY }));
  assert.equal(err.code, 'S2-USAGE');
});
