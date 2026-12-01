import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { decision, engineGuardrail } from '../support/model-fixture.mjs';
import { failingGit } from '../support/engine-git.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

const GIT_INSTEAD = 'make sure git works in this repository and run again';

/**
 * A command guardrail whose program prints `lines` on standard error and fails.
 * @param {string} id
 * @param {readonly string[]} lines
 * @returns {Record<string, any>}
 */
function failing(id, lines) {
  return { ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', `for (const l of ${JSON.stringify(lines)}) console.error(l); process.exit(3)`] } }, scope: ['src/**'], instead: 'fix the command' };
}

/**
 * @param {Array<Record<string, any>>} guardrails
 * @param {Record<string, string>} [files]
 */
function repoWith(guardrails, files = {}) {
  /** @type {Record<string, string>} */
  const fixtures = {};
  for (const g of guardrails) {
    fixtures[`.square2/fixtures/${g.id}/bad/src/a.ts`] = 'export {};\n';
    fixtures[`.square2/fixtures/${g.id}/good/src/a.ts`] = 'export {};\n';
  }
  return pipelineRepo({ guardrails, edit: (m) => { m.architecture = null; }, files: { ...fixtures, ...files } });
}

test('the lines of one program stay together and in the order it printed them; the groups come in a fixed order, each once', async () => {
  const repo = repoWith([failing('S2-CMD-ZED', ['zz first', 'aa second']), failing('S2-CMD-ALPHA', ['mm first', 'bb second'])]);
  for (const concurrency of [1, 4]) {
    const r = await pipeline(repo.root, { concurrency });
    assert.equal(r.exitCode, 2);
    const notices = r.stderr.slice(0, -1);
    assert.deepEqual(notices, [
      'guardrail S2-CMD-ALPHA: mm first',
      'guardrail S2-CMD-ALPHA: bb second',
      'guardrail S2-CMD-ZED: zz first',
      'guardrail S2-CMD-ZED: aa second',
    ], `concurrency ${concurrency}`);
  }
});

test('a notice of the tool itself keeps its place among the groups', async () => {
  const repo = repoWith([failing('S2-CMD-ZED', ['zz first', 'aa second'])]);
  /** @type {string[]} */
  const streamed = [];
  const r = await pipeline(repo.root, { notice: (l) => streamed.push(l) });
  assert.deepEqual(r.stderr.slice(0, -1), ['guardrail S2-CMD-ZED: zz first', 'guardrail S2-CMD-ZED: aa second']);
  assert.deepEqual(streamed.slice(0, 2), ['guardrail S2-CMD-ZED: zz first', 'guardrail S2-CMD-ZED: aa second'], 'the stream gets each line in the order it was printed');
});

test('the first status of the tree: a failed git is one line, and what git printed is a notice', async () => {
  const repo = repoWith([]);
  const git = failingGit('status');
  try {
    const r = await pipeline(repo.root);
    assert.equal(r.exitCode, 2);
    assert.deepEqual(r.stdout, [`[S2-TOOL] git failed while taking the status of the tree: it exited 128 — Instead: ${GIT_INSTEAD}`]);
    assert.ok(r.stderr.includes('git (taking the status of the tree): fatal: simulated failure in .'), r.stderr.join('\n'));
  } finally {
    git.restore();
  }
});

test('the list of files of the tree: a failed git is one line, and what git printed is a notice', async () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  const git = failingGit('--others', 1);
  try {
    const r = await pipeline(repo.root);
    assert.equal(r.exitCode, 2);
    assert.ok(r.stdout.includes(`[S2-TOOL] git failed while listing the files of the tree: it exited 128 — Instead: ${GIT_INSTEAD}`), r.stdout.join('\n'));
    assert.ok(r.stderr.includes('git (listing the files of the tree): fatal: simulated failure in .'), r.stderr.join('\n'));
  } finally {
    git.restore();
  }
});

test('the text of a finding is the data of its check: a subject with the path of the checkout is kept, and one notice says so', async () => {
  const id = 'S2-CMD-PATH';
  const print = 'const p = require("node:path"); const r = process.env.SQUARE2_ROOT; if (require("node:fs").existsSync(p.join(r, "src/bad.ts"))) console.log(JSON.stringify({ path: p.join(r, "src/bad.ts"), subject: "in " + r }))';
  const g = { ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', print] } }, scope: ['src/**'], instead: 'fix it' };
  const repo = repoWith([g], { 'src/bad.ts': 'export {};\n', [`.square2/fixtures/${id}/bad/src/bad.ts`]: 'export {};\n' });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, r.stdout.join('\n'));
  assert.deepEqual(r.stdout, [`[${id}] src/bad.ts in ${repo.root} — Instead: fix it`]);
  const finding = JSON.parse(r.text).findings[0];
  assert.equal(finding.message, `in ${repo.root}`);
  assert.equal(finding.subject, `in ${repo.root}`, 'the subject, the input of the fingerprint, is not touched');
  const notice = `notice: guardrail ${id}: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root`;
  assert.equal(r.stderr.filter((l) => l === notice).length, 1, r.stderr.join('\n'));
});
