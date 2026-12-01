import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, cleanup, createRepo, withArchitecture } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * @param {string[]} prepare
 * @returns {Promise<string[]>} the diagnostics of the base architecture whose first registry has this prepare command
 */
async function diagnosticsWith(prepare) {
  const repo = createRepo((m) => {
    withArchitecture(m);
    /** @type {Record<string, any>} */ (m.architecture).registries[0].prepare = prepare;
  });
  return (await loadModel(repo.root, { today: TODAY })).diagnostics;
}

test('a prepare command that names {out} is S2-MODEL; one that names {root} is valid', async () => {
  const lines = await diagnosticsWith(['node', 'build.mjs', '--into', '{out}/lib']);
  assert.ok(lines.some((l) => l.startsWith('[S2-MODEL] .square2/') && l.includes('registries/reg-items prepare has an {out} argument, but a prepare command runs in the checkout before any output directory exists and may write ignored paths only')), lines.join('\n'));
  assert.deepEqual(await diagnosticsWith(['node', 'build.mjs', '{root}']), []);
});
