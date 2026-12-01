import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { checkMini, cleanup, copyMiniRepoV2 } from '../support/pipeline-fixture.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';

after(cleanup);

test('check: the notices of a failed cruise keep the order of its lines and the path labels of the caller', async () => {
  const dir = copyMiniRepoV2();
  const real = realpathSync(dir);
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    if (argv[0] === 'fake-depcruise' && !argv.includes('--version') && opts.cwd === real) return { code: 2, signal: null, stdout: '', stderr: 'zeta: the first line\nalpha: cannot resolve /srv/elsewhere/pkg/index.ts\nmiddle line\n' };
    return fakeRun(argv, opts);
  };
  const r = await checkMini(dir, { run, paths: [['/srv/elsewhere', '<elsewhere>']] });
  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.stdout, ['[S2-ENGINE-FAILED] dependency-cruiser exited 2 without output — Instead: run dependency-cruiser on its own and fix the error that its notices show']);
  assert.deepEqual(r.stderr, [
    'dependency-cruiser: zeta: the first line',
    'dependency-cruiser: alpha: cannot resolve <elsewhere>/pkg/index.ts',
    'dependency-cruiser: middle line',
    'square2: cannot give a verdict (1 problem(s))',
  ]);
});
