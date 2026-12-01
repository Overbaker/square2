import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { cleanup, createRepo, withArchitecture } from '../support/model-fixture.mjs';
import { headOf, judge, shown } from '../support/judge-fixture.mjs';

after(cleanup);

/** How the base holds its model. */
const BASES = /** @type {const} */ (['none', 'guardrails-only', 'model', 'model-with-architecture']);
/** What the candidate does to the model of the base. */
const CANDIDATES = /** @type {const} */ (['keep', 'add-model', 'delete-model', 'delete-policy', 'corrupt-policy', 'reword']);

test('P10 the judge reports adoption exactly when the base has no policy file', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...BASES), fc.constantFrom(...CANDIDATES), async (baseKind, candidateKind) => {
    const repo = createRepo(baseKind === 'model-with-architecture' ? withArchitecture : undefined);
    const full = headOf(repo);
    if (baseKind === 'none') repo.remove('.square2');
    if (baseKind === 'guardrails-only') repo.remove('.square2/policy.json');
    const base = repo.commit('base');
    const hasPolicy = baseKind === 'model' || baseKind === 'model-with-architecture';

    if (candidateKind === 'add-model') repo.git(['checkout', full, '--', '.square2']);
    if (candidateKind === 'delete-model' && baseKind !== 'none') repo.remove('.square2');
    if (candidateKind === 'delete-policy' && hasPolicy) repo.remove('.square2/policy.json');
    if (candidateKind === 'corrupt-policy') repo.put('.square2/policy.json', '{ "schema_version": 2, broken\n');
    if (candidateKind === 'reword') repo.put('README.md', '# Reworded\n');
    repo.commit('candidate');

    const result = await judge(repo, base);
    assert.equal(result.policy?.adoption === true, !hasPolicy, `${baseKind} / ${candidateKind}: ${shown(result)}`);
    if (!hasPolicy) {
      assert.equal(result.exitCode, 0, shown(result));
      assert.match(result.stdout, /^\[S2-ADOPTION\] /m);
    } else {
      assert.doesNotMatch(result.stdout, /S2-ADOPTION/);
      const removed = candidateKind === 'delete-model' || candidateKind === 'delete-policy';
      const expected = candidateKind === 'corrupt-policy' ? 2 : removed ? 1 : 0;
      assert.equal(result.exitCode, expected, `${baseKind} / ${candidateKind}: ${shown(result)}`);
      if (removed) assert.match(result.stdout, /^policy_digest: [0-9a-f]{64}$/m);
    }
    cleanup();
  }), { numRuns: 12 });
});
