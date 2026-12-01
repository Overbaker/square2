import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli } from '../support/cli-fixture.mjs';
import { decision, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { cleanup, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

const ID = 'S2-CMD-TIME';

/** A program that prints the time, its directory, a temporary path and a random number, then fails. */
const FAILING = [
  "import { tmpdir } from 'node:os';",
  "import { join } from 'node:path';",
  'console.error(`started at ${new Date().toISOString()} ${process.hrtime.bigint()}`);',
  'console.error(`in ${process.cwd()}`);',
  'console.error(`scratch ${join(tmpdir(), String(Math.random()))}`);',
  'console.log(`noise ${Math.random()}`);',
  'process.exit(3);',
  '',
].join('\n');

/**
 * @returns {Record<string, any>} a command guardrail whose program prints something new on every run and fails
 */
function commandGuardrail() {
  return { ...engineGuardrail(), id: ID, proof: decision(ID, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', 'tools/fail.mjs'] } }, scope: ['src/**'], instead: 'fix the command' };
}

test('Same tree twice: a command whose standard error differs between runs gives the same standard output and the same report; its last lines are notices', async () => {
  const repo = pipelineRepo({
    guardrails: [commandGuardrail()],
    edit: (m) => { m.architecture = null; },
    files: {
      'tools/fail.mjs': FAILING,
      [`.square2/fixtures/${ID}/bad/src/a.ts`]: 'export {};\n',
      [`.square2/fixtures/${ID}/good/src/a.ts`]: 'export {};\n',
    },
  });
  const out = tempDir('square2-program-output-');
  const runs = [];
  for (const name of ['first.json', 'second.json']) {
    const r = await cli(['check', '--report', join(out, name)], { cwd: repo.root });
    runs.push({ ...r, report: readFileSync(join(out, name), 'utf8') });
  }
  const [first, second] = /** @type {[typeof runs[0], typeof runs[0]]} */ (runs);
  assert.equal(first.code, 2, first.stdout + first.stderr);
  assert.equal(first.stdout, second.stdout, 'standard output holds no output of the program');
  assert.equal(first.report, second.report, 'the report holds no output of the program');
  assert.ok(first.stdout.split('\n').includes(`[S2-ENGINE-FAILED] guardrail ${ID}: command exited 3 without finding lines — Instead: make the command print one JSON object per finding, {"path": ..., "line": ..., "subject": ...}, or fix the error that its notices show`), first.stdout);
  assert.ok(JSON.parse(first.report).diagnostics.some((/** @type {string} */ d) => d.startsWith(`[S2-ENGINE-FAILED] guardrail ${ID}: command exited 3 without finding lines — `)));
  for (const text of [first.stdout, first.report]) {
    assert.doesNotMatch(text, /started at|scratch|noise/);
    for (const path of [repo.root, out, tmpdir()]) assert.ok(!text.includes(path), `holds ${path}`);
  }
  const notices = first.stderr.split('\n');
  assert.ok(notices.some((l) => new RegExp(`^guardrail ${ID}: started at \\d{4}-\\d\\d-\\d\\dT`).test(l)), first.stderr);
  assert.ok(notices.includes(`guardrail ${ID}: in .`), first.stderr);
  assert.ok(notices.some((l) => new RegExp(`^guardrail ${ID}: scratch <tmp>/0\\.\\d+$`).test(l)), first.stderr);
  assert.ok(!first.stderr.includes(repo.root), 'the root of the repository is replaced in the notices');
  assert.notEqual(first.stderr, second.stderr, 'the notices are where the output of the program goes');
});
