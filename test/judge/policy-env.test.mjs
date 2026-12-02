import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, createRepo } from '../support/model-fixture.mjs';
import { headOf, judge, keys, policyLines, shown } from '../support/judge-fixture.mjs';

after(cleanup);

/**
 * A repository whose policy names `before` in env; a commit names `after` instead.
 * @param {string[] | undefined} before
 * @param {string[] | undefined} after
 */
async function judged(before, after) {
  const repo = createRepo((m) => { if (before) m.policy.env = before; });
  const base = headOf(repo);
  if (after) repo.model.policy.env = after;
  else delete repo.model.policy.env;
  repo.write('policy', repo.model.policy);
  repo.commit('change env');
  return judge(repo, base);
}

test('judge: a name added to policy.env needs an approval at the base, also the first one', async () => {
  for (const [before, after] of /** @type {Array<[string[] | undefined, string[]]>} */ ([[['VITEST_MAX_WORKERS'], ['VITEST_MAX_WORKERS', 'JOBS']], [undefined, ['JOBS']], [[], ['JOBS']]])) {
    const result = await judged(before, after);
    assert.equal(result.exitCode, 1, shown(result));
    assert.deepEqual(keys(result), ['policy.env']);
    assert.deepEqual(policyLines(result), ['[S2-POLICY] policy.env — Instead: keep the constraint, or get an approval at the base']);
  }
});

test('judge: a name removed from policy.env, the whole list removed, or the same names in another order need none', async () => {
  for (const [before, after] of /** @type {Array<[string[], string[] | undefined]>} */ ([[['VITEST_MAX_WORKERS', 'JOBS'], ['JOBS']], [['JOBS'], undefined], [['JOBS', 'VITEST_MAX_WORKERS'], ['VITEST_MAX_WORKERS', 'JOBS']]])) {
    const result = await judged(before, after);
    assert.equal(result.exitCode, 0, shown(result));
    assert.deepEqual(keys(result), []);
  }
});

test('judge: a case variant of a declared name is a new name and needs an approval', async () => {
  const result = await judged(['VITEST_MAX_WORKERS'], ['vitest_max_workers']);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['policy.env']);
});
