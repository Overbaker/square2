import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { archiveReports, cacheReport, reportProblem } from '../../src/kernel/reports.mjs';
import { createRepo, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { ENGINE_ID, cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

/** A clean committed repository with the pattern guardrail and the reports of a passing and a failing check. */
async function reports() {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  const sha = repo.git(['rev-parse', 'HEAD']);
  const pass = /** @type {Record<string, any>} */ (JSON.parse((await pipeline(repo.root)).text));
  repo.put('src/v.ts', "import x from 'vendor';\n");
  repo.commit('violation');
  const failSha = repo.git(['rev-parse', 'HEAD']);
  const fail = /** @type {Record<string, any>} */ (JSON.parse((await pipeline(repo.root)).text));
  return { repo, sha, pass, failSha, fail };
}

const R = await reports();

test('reportProblem: the two reports of finished full checks are complete', () => {
  assert.equal(R.pass.exit_code, 0);
  assert.equal(R.fail.exit_code, 1);
  assert.equal(reportProblem(JSON.stringify(R.pass), R.sha), null);
  assert.equal(reportProblem(JSON.stringify(R.fail), R.failSha), null);
});

test('reportProblem refuses what no finished full check gives', () => {
  /** @type {Array<[Record<string, any>, string, (doc: Record<string, any>) => void, RegExp]>} */
  const cases = [
    [R.pass, R.sha, (d) => { d.plan.mode = 'only'; d.plan.only = [ENGINE_ID]; }, /narrowed plan/],
    [R.pass, R.sha, (d) => { d.guardrails[ENGINE_ID].unknown = true; }, new RegExp(`guardrail ${ENGINE_ID}, which a check could not judge`)],
    [R.pass, R.sha, (d) => { d.diagnostics = ['[S2-TOOL] x — Instead: y']; }, /diagnostic/],
    [R.fail, R.failSha, (d) => { d.exit_code = 0; }, /exit_code 0, but its findings and stale entries give 1/],
    [R.pass, R.sha, (d) => { d.stale = [{ fingerprint: 'a'.repeat(64), guardrail: ENGINE_ID, path: 'src/a.ts', subject: 's', count: 1, found: 0 }]; }, /exit_code 0, but .* give 1/],
    [R.pass, R.sha, (d) => { d.exit_code = 1; }, /exit_code 1, but .* give 0/],
    [R.fail, R.failSha, (d) => { d.findings[0].class = 'baselined'; }, /counts 1 new for guardrail/],
    [R.fail, R.failSha, (d) => { d.findings = []; }, /counts 1 hits for guardrail/],
    [R.pass, '', (d) => { d.head_sha = ''; }, /40 to 64 hex digits/],
  ];
  for (const [base, sha, change, why] of cases) {
    const doc = structuredClone(base);
    change(doc);
    assert.match(String(reportProblem(JSON.stringify(doc), sha)), why, why.source);
  }
});

test('cacheReport: a link or a file at the cache directory or at the directory of the commit is S2-TOOL and nothing is written', async () => {
  const { repo, failSha, fail } = R;
  const gitDir = repo.git(['rev-parse', '--absolute-git-dir']);
  const elsewhere = tempDir('square2-elsewhere-');
  const top = join(gitDir, 'square2-reports');
  symlinkSync(elsewhere, top);
  await assert.rejects(cacheReport(repo.root, fail), (err) => err instanceof ToolError && err.code === 'S2-TOOL' && /is a symbolic link/.test(err.message));
  assert.deepEqual(readdirSync(elsewhere), []);
  writeFileSync(join(elsewhere, 'marker'), '');
  rmSync(top);
  mkdirSync(top);
  symlinkSync(elsewhere, join(top, failSha));
  await assert.rejects(cacheReport(repo.root, fail), (err) => err instanceof ToolError && err.code === 'S2-TOOL' && /is a symbolic link/.test(err.message));
  assert.deepEqual(readdirSync(elsewhere), ['marker']);
  rmSync(join(top, failSha));
  writeFileSync(join(top, failSha), 'a file');
  await assert.rejects(cacheReport(repo.root, fail), (err) => err instanceof ToolError && err.code === 'S2-TOOL' && /is no directory/.test(err.message));
  rmSync(join(top, failSha));
  const file = await cacheReport(repo.root, fail);
  assert.ok(file !== null && existsSync(file));
});

test('cacheReport: a repository without a commit gives null', async () => {
  const repo = createRepo(undefined, { commit: false });
  assert.equal(await cacheReport(repo.root, R.pass), null);
});

test('archiveReports: a source that already is its target stays, and no line is given for it', () => {
  const dir = tempDir('square2-archive-same-');
  const file = join(dir, 'r.json');
  const text = JSON.stringify(R.pass);
  writeFileSync(file, text);
  assert.deepEqual(archiveReports([file], dir, R.sha), []);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.deepEqual(readdirSync(dir), ['r.json']);
});
