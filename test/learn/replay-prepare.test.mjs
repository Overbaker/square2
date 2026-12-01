import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { replay } from '../../src/learn/replay.mjs';
import { ENGINE_ID, REGISTRY, TODAY, cleanup, itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';
import { VIOLATION } from '../support/learn-fixture.mjs';

after(cleanup);

/**
 * A repository with the engine guardrail of model-fixture and ARCH-REGISTRY in enforce, one
 * registry whose prepare command is scripts/prep.mjs, and three commits: c0 (the model), c1 (a
 * violation of the engine guardrail), c2 (unrelated).
 */
function history() {
  const repo = pipelineRepo({
    guardrails: [engineGuardrail(), builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/prep.mjs'] })],
    files: { 'scripts/prep.mjs': '\n' },
  });
  repo.put('src/b.ts', VIOLATION);
  const c1 = repo.commit('add a violation');
  repo.put('docs/note.md', 'note\n');
  const c2 = repo.commit('unrelated');
  return { repo, c1, c2 };
}

/** The real runner, counting the starts of the prepare command. */
function counting() {
  const seen = { prepares: 0 };
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    if (argv[1] === 'scripts/prep.mjs') seen.prepares++;
    return processRun(argv, opts);
  };
  return { run, seen };
}

test('replay of a guardrail other than ARCH-REGISTRY runs no prepare command at any replayed commit, in a model with ARCH-REGISTRY in enforce', async () => {
  const { repo, c1, c2 } = history();
  const c = counting();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY, run: c.run });
  assert.equal(results[0]?.report.commit.fires, true);
  assert.equal(results[0]?.newly, true);
  const again = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c2, today: TODAY, run: c.run });
  assert.equal(again.results[0]?.report.commit.fires, true);
  assert.equal(c.seen.prepares, 0, 'no prepare command ran in the replay of the engine guardrail');
});

test('replay of ARCH-REGISTRY itself runs the prepare command, once at the commit and once at its parent', async () => {
  const { repo, c2 } = history();
  const c = counting();
  const { results } = await replay({ root: repo.root, guardrail: REGISTRY, commit: c2, today: TODAY, run: c.run });
  assert.equal(results[0]?.report.guardrail, REGISTRY);
  assert.equal(results[0]?.report.commit.fires, false);
  assert.equal(c.seen.prepares, 2);
});
