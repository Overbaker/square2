import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { run as processRun } from '../../src/base/process.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/base/process.mjs').Run} Run */

/** Exits 3 after it printed the root it was given. */
const PREP = "console.error('prepare failed in ' + process.argv[2]);\nprocess.exit(3);\n";

/** @type {Run} */
const stopped = async (argv, opts) => (argv[1] === 'scripts/prep.mjs' ? { code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true } : processRun(argv, opts));

test('the S2-TOOL line of a failed or stopped prepare names the command as the model writes it: the same bytes at a plain path, one with a space and one with a quote', { timeout: 60_000 }, async () => {
  const spec = programSpec(0, 1);
  spec.registries[0].prepare = ['node', 'scripts/prep.mjs', '{root}'];
  const repo = pipelineRepo({ guardrails: spec.guardrails, registries: spec.registries, files: { ...spec.files, 'scripts/prep.mjs': PREP } });
  const parent = tempDir('square2-prepare-paths-');
  const roots = ['plain', 'with space', "o'reilly"].map((name) => {
    const root = join(parent, name);
    cpSync(repo.root, root, { recursive: true });
    return root;
  });
  for (const run of [undefined, stopped]) {
    /** @type {Array<{ stdout: string[], diagnostics: unknown }>} */
    const seen = [];
    for (const root of roots) {
      const r = await pipeline(root, run ? { run } : {});
      assert.equal(r.exitCode, 2, shown(r));
      seen.push({ stdout: r.stdout, diagnostics: /** @type {any} */ (r.report).diagnostics });
      for (const text of [...r.stdout, ...r.stderr, JSON.stringify(r.report)]) assert.ok(!text.includes(parent), `${root}: ${text}`);
    }
    assert.match(seen[0]?.stdout[0] ?? '', /: node scripts\/prep\.mjs \{root\}; checks may read its output/);
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[2], seen[0]);
  }
});
