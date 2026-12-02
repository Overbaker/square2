import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as processRun } from '../../src/base/process.mjs';
import { generateRegistries, prepareRegistries } from '../../src/checks/builtin/registries.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, cleanup, itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { ITEMS } from '../support/registry-fixture.mjs';

after(cleanup);

/** @param {string} file @returns {string} code that writes the two variables it sees into build/<file> */
const record = (file) => `require('node:fs').mkdirSync('build', { recursive: true });
require('node:fs').writeFileSync('build/${file}', JSON.stringify({ declared: process.env.DECLARED_WORKERS ?? null, undeclared: process.env.UNDECLARED_WORKERS ?? null }));
`;

/** A repository whose registry records the environment of its prepare command and its generator. */
async function recordingRepo() {
  const repo = pipelineRepo({
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/prep.cjs'] })],
    files: {
      '.gitignore': '/build/\n',
      'scripts/prep.cjs': record('prep-env.json'),
      'gen/items.mjs': `${ITEMS}import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n${record('gen-env.json')}`,
    },
    edit: (m) => { m.policy.env = ['DECLARED_WORKERS']; },
  });
  const model = await loadModel(repo.root, { today: TODAY });
  assert.deepEqual(model.diagnostics, []);
  return { root: repo.root, model };
}

/**
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withCallerEnv(work) {
  const saved = [process.env.DECLARED_WORKERS, process.env.UNDECLARED_WORKERS];
  process.env.DECLARED_WORKERS = '4';
  process.env.UNDECLARED_WORKERS = '9';
  try {
    return await work();
  } finally {
    for (const [k, v] of /** @type {Array<[string, string | undefined]>} */ ([['DECLARED_WORKERS', saved[0]], ['UNDECLARED_WORKERS', saved[1]]])) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** @param {string} root @param {string} file */
const seenIn = (root, file) => JSON.parse(readFileSync(join(root, 'build', file), 'utf8'));

test('generateRegistries with a plain runner gives the prepare command and the generator the declared names', async () => {
  const { root, model } = await recordingRepo();
  const g = await withCallerEnv(() => generateRegistries({ root, model, run: processRun, notice: () => {} }));
  assert.deepEqual(g.problems, []);
  assert.deepEqual(seenIn(root, 'prep-env.json'), { declared: '4', undeclared: null });
  assert.deepEqual(seenIn(root, 'gen-env.json'), { declared: '4', undeclared: null });
});

test('prepareRegistries with a plain runner gives the prepare command the declared names', async () => {
  const { root, model } = await recordingRepo();
  const prepared = await withCallerEnv(() => prepareRegistries({ root, model, run: processRun }));
  assert.equal(prepared.stopped, null);
  assert.deepEqual(seenIn(root, 'prep-env.json'), { declared: '4', undeclared: null });
});
