import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_FILES, formatModelFile, loadModelAt, readModelTexts } from '../../src/model/load.mjs';
import { TODAY, baseModel, cleanup, createRepo, modelTexts } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * @param {(m: import('../support/model-fixture.mjs').ModelSpec) => void} edit
 * @returns {string[]} the diagnostics of the edited base model
 */
function diagnosticsOf(edit) {
  const m = baseModel();
  edit(m);
  const texts = modelTexts(m);
  /** @type {Record<string, string>} */
  const byKey = {};
  for (const [key, path] of Object.entries(MODEL_FILES)) if (texts[path] !== undefined) byKey[key] = texts[path];
  return readModelTexts(byKey, { today: TODAY }).diagnostics;
}

test('a model file whose text holds the escape of U+0000 is [S2-MODEL]', () => {
  const inValue = diagnosticsOf((m) => { m.policy.branch = 'main\u0000x'; });
  assert.ok(formatModelFile({ branch: 'a\u0000' }).includes('\\u0000'));
  assert.ok(inValue.some((d) => d.startsWith('[S2-MODEL] .square2/policy.json holds the character U+0000')), inValue.join('\n'));
  const inLaw = diagnosticsOf((m) => { /** @type {Record<string, any>} */ (m.guardrails[0]).law = 'A law\u0000 with a NUL.'; });
  assert.ok(inLaw.some((d) => d.startsWith('[S2-MODEL] .square2/guardrails.json holds the character U+0000')), inLaw.join('\n'));
  const inKey = diagnosticsOf((m) => { m.review = { schema_version: 2, budget: { jobs: { 'a\u0000b': 1 } } }; });
  assert.ok(inKey.some((d) => d.startsWith('[S2-MODEL] .square2/review.json holds the character U+0000')), inKey.join('\n'));
  const inEvidence = diagnosticsOf((m) => { m.approvals = { schema_version: 2, approvals: [{ id: 'A-1', approver: 'x\u0000', date: TODAY, reason: 'r', adr: 'a' }] }; });
  assert.ok(inEvidence.some((d) => d.startsWith('[S2-MODEL] .square2/approvals.json holds the character U+0000')), inEvidence.join('\n'));
});

test('a backslash followed by u0000 is no U+0000', () => {
  assert.deepEqual(diagnosticsOf((m) => { /** @type {Record<string, any>} */ (m.guardrails[0]).law = 'The text \\u0000 is six characters.'; }), []);
});

test('the model of a commit with the escape of U+0000 is [S2-MODEL] as well', async () => {
  const repo = createRepo();
  repo.write('policy', { ...repo.model.policy, branch: 'ma\u0000in' });
  const commit = repo.commit('a NUL in the branch');
  const at = await loadModelAt(repo.root, commit, { today: TODAY });
  assert.equal(at.present, true);
  assert.ok(at.model?.diagnostics.some((d) => d.includes('.square2/policy.json holds the character U+0000')), at.model?.diagnostics.join('\n'));
});
