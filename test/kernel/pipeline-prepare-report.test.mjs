import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

test('a prepare stopped by its time limit is reported right after the prepare phase, and no self-test runs', async () => {
  const spec = programSpec(1, 1);
  spec.registries[0].prepare = ['node', 'prep.mjs'];
  const files = { ...spec.files, '.square2/fixtures/S2-FLAG-A/bad/other.txt': 'x\n' };
  delete files['.square2/fixtures/S2-FLAG-A/bad/flag.txt'];
  const repo = pipelineRepo({ guardrails: spec.guardrails, registries: spec.registries, files });
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => (argv[1] === 'prep.mjs' ? { code: null, signal: 'SIGTERM', stdout: '', stderr: 'slow build\n', timedOut: true } : processRun(argv, opts));
  const r = await pipeline(repo.root, { run });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(!r.stdout.some((l) => l.startsWith('[S2-SELFTEST]')), shown(r));
  assert.deepEqual(r.stdout, ['[S2-TOOL] registry reg-0: the prepare command was stopped at its time limit of 900 s: node prep.mjs; checks may read its output, so the run ends without a verdict — Instead: make it finish within the limit, or raise generator.timeout_s of registry reg-0 in .square2/architecture.json']);
  assert.equal(r.stderr.filter((l) => l === 'registry reg-0: slow build').length, 1, shown(r));
});
