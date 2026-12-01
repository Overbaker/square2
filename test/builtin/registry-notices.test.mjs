import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { SECRET_NOTICE } from '../../src/checks/engine-util.mjs';
import { cleanup } from '../support/repo-fixture.mjs';
import { registryRepo, runCheck, runGenerate } from '../support/registry-fixture.mjs';

after(cleanup);

test('the notices of a failed generator pass the one filter: secrets hidden, the root, the output directory and the home directory replaced, colour sequences removed', async () => {
  const repo = registryRepo();
  /** @type {import('../../src/base/process.mjs').Run} */
  const failing = async (argv, opts) => {
    const out = argv.find((a) => a.includes('square2-registries-')) ?? opts.cwd;
    const stderr = [
      `tok=${'ghp_' + 'Z'.repeat(36)}`,
      `out=${out}/1`,
      `Error in ${opts.cwd}.`,
      `\u001b[31m${opts.cwd}/gen/items.mjs\u001b[0m: failed`,
      `cache in ${homedir()}/.cache/x`,
      '',
    ].join('\n');
    return { code: 2, signal: null, stdout: '', stderr };
  };
  const res = await runCheck(repo, { run: failing });
  const own = res.notices.filter((n) => n.startsWith('registry reg-zeta-items: '));
  assert.deepEqual(own, [
    `registry reg-zeta-items: ${SECRET_NOTICE}`,
    'registry reg-zeta-items: out=<out>/1',
    'registry reg-zeta-items: Error in ..',
    'registry reg-zeta-items: ./gen/items.mjs: failed',
    'registry reg-zeta-items: cache in ~/.cache/x',
  ]);
  const g = await runGenerate(repo, { run: failing });
  assert.deepEqual(g.notices, [
    `registry reg-zeta-items: ${SECRET_NOTICE}`,
    'registry reg-zeta-items: out=./1',
    'registry reg-zeta-items: Error in ..',
    'registry reg-zeta-items: ./gen/items.mjs: failed',
    'registry reg-zeta-items: cache in ~/.cache/x',
  ], 'generate writes into the checkout, so its output directory is the root');
});
