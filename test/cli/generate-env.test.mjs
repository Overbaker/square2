import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli } from '../support/cli-fixture.mjs';
import { cleanup, itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { ITEMS } from '../support/registry-fixture.mjs';

after(cleanup);

test('generate gives the generators of the registries the names of policy.env', async () => {
  const repo = pipelineRepo({ edit: (m) => { m.policy.env = ['DECLARED_WORKERS']; } });
  /** @type {Array<readonly string[] | undefined>} */
  const passed = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    if (argv[1] === 'gen/items.mjs') passed.push(opts.passEnv);
    return processRun(argv, opts);
  };
  const r = await cli(['generate'], { cwd: repo.root, run });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(passed, [['DECLARED_WORKERS']]);
});

/** @param {string} file @returns {string} code that writes the two variables it sees into build/<file> */
const record = (file) => `require('node:fs').mkdirSync('build', { recursive: true });
require('node:fs').writeFileSync('build/${file}', JSON.stringify({ declared: process.env.DECLARED_WORKERS ?? null, undeclared: process.env.UNDECLARED_WORKERS ?? null }));
`;

test('generate: a real prepare command and a real generator see the declared variable and not an undeclared one', async () => {
  const repo = pipelineRepo({
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/prep.cjs'], generator: { argv: ['node', 'gen/items.mjs', '--out-root', '{out}'] } })],
    files: {
      '.gitignore': '/build/\n',
      'scripts/prep.cjs': record('prep-env.json'),
      'gen/items.mjs': `${ITEMS}import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n${record('gen-env.json')}`,
    },
    edit: (m) => { m.policy.env = ['DECLARED_WORKERS']; },
  });
  const saved = [process.env.DECLARED_WORKERS, process.env.UNDECLARED_WORKERS];
  process.env.DECLARED_WORKERS = '4';
  process.env.UNDECLARED_WORKERS = '9';
  try {
    const r = await cli(['generate'], { cwd: repo.root });
    assert.equal(r.code, 0, r.stdout + r.stderr);
  } finally {
    for (const [k, v] of /** @type {Array<[string, string | undefined]>} */ ([['DECLARED_WORKERS', saved[0]], ['UNDECLARED_WORKERS', saved[1]]])) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  for (const file of ['prep-env.json', 'gen-env.json']) {
    assert.deepEqual(JSON.parse(readFileSync(join(repo.root, 'build', file), 'utf8')), { declared: '4', undeclared: null }, file);
  }
});
