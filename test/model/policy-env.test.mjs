import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * @param {unknown} env
 * @returns {Promise<string[]>} the diagnostics of the base model with this `env` in its policy
 */
async function diagnosticsWith(env) {
  const repo = createRepo((m) => { m.policy.env = env; });
  return (await loadModel(repo.root, { today: TODAY })).diagnostics;
}

test('policy.env: a list of exact names is valid, and the loaded policy holds it', async () => {
  const repo = createRepo((m) => { m.policy.env = ['VITEST_MAX_WORKERS', 'pytest_workers', '_UNDER']; });
  const model = await loadModel(repo.root, { today: TODAY });
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.policy.env, ['VITEST_MAX_WORKERS', 'pytest_workers', '_UNDER']);
  assert.deepEqual(await diagnosticsWith(Array.from({ length: 32 }, (_, i) => `NAME_${i}`)), []);
});

test('policy.env: an invalid name, more than 32 names and a duplicate are refused by the schema', async () => {
  for (const bad of ['1ST', 'A-B', 'A B', 'PREFIX_*', '']) {
    const lines = await diagnosticsWith([bad]);
    assert.ok(lines.some((l) => l.startsWith('[S2-MODEL] .square2/policy.json /env/0 must match ^[A-Za-z_][A-Za-z0-9_]*$')), `${JSON.stringify(bad)}: ${lines.join('\n')}`);
  }
  const many = await diagnosticsWith(Array.from({ length: 33 }, (_, i) => `NAME_${i}`));
  assert.ok(many.some((l) => l.startsWith('[S2-MODEL] .square2/policy.json /env must have at most 32 item(s)')), many.join('\n'));
  const twice = await diagnosticsWith(['VITEST_MAX_WORKERS', 'VITEST_MAX_WORKERS']);
  assert.ok(twice.some((l) => l.startsWith('[S2-MODEL] .square2/policy.json /env/1 duplicates an earlier item')), twice.join('\n'));
  const notList = await diagnosticsWith('VITEST_MAX_WORKERS');
  assert.ok(notList.some((l) => l.startsWith('[S2-MODEL] .square2/policy.json /env ')), notList.join('\n'));
});

test('policy.env: a name that the denied pattern matches is S2-MODEL with an Instead', async () => {
  for (const name of ['GITHUB_TOKEN', 'NPM_TOKEN', 'NODE_OPTIONS', 'SQ2_LLM_KEY', 'ACTIONS_RUNTIME_URL', 'DEPLOY_KEY']) {
    const lines = await diagnosticsWith(['VITEST_MAX_WORKERS', name]);
    assert.deepEqual(lines, [`[S2-MODEL] .square2/policy.json env names ${name}, which the denied pattern of started programs matches, so it can never reach a program — Instead: remove the name from env: a variable that the denied pattern matches (a token, a key, a GitHub or Actions variable, NODE_OPTIONS) never reaches a started program; pass such a value to the program another way`], name);
  }
});
