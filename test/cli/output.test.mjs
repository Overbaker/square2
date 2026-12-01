import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, TODAY, VIOLATION, cli, reportErrors, shown, simpleRepo, snapshot } from '../support/cli-fixture.mjs';
import { impactRepo } from '../support/impact-fixture.mjs';
import { archRepo } from '../support/repo-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';
import { copyMiniRepoV2 } from '../support/pipeline-fixture.mjs';

after(cleanup);

/**
 * Run the binary with standard output closed by the reader at once.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, stderr: string }>}
 */
function closedPipe(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, SQUARE2_TODAY: TODAY }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy();
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

test('a broken pipe on standard output ends the process quietly with the exit code that the command computed', async () => {
  const repo = simpleRepo();
  repo.put('src/b.ts', VIOLATION);
  for (let i = 0; i < 40; i++) repo.put(`src/b${i}.ts`, VIOLATION);
  const finding = await closedPipe(['check'], repo.root);
  assert.equal(finding.code, 1, finding.stderr);
  assert.equal(finding.signal, null);
  assert.doesNotMatch(finding.stderr, /Error|^\s+at /m);
  const usage = await closedPipe(['frobnicate'], repo.root);
  assert.equal(usage.code, 2, usage.stderr);
  assert.doesNotMatch(usage.stderr, /Error|^\s+at /m);
});

test('the line of an internal error holds no absolute path; the message and the stack go to standard error', async () => {
  const repo = archRepo();
  const secret = join(tempDir('square2-cli-internal-'), 'deep', 'file.txt');
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async () => { throw new TypeError(`cannot open ${secret}`); };
  const r = await cli(['check'], { cwd: repo.root, run });
  assert.equal(r.code, 2, shown(r));
  assert.equal(r.stdout, '[S2-TOOL] internal error: cannot open <path>\n');
  assert.ok(r.stderr.includes(`TypeError: cannot open ${secret}`));
});

test('a step summary that cannot be written is one notice without a path, after the report, and the exit code stays', async () => {
  const dir = copyMiniRepoV2();
  const out = tempDir('square2-cli-summary-');
  const summary = join(out, 'summary-dir');
  mkdirSync(summary);
  const report = join(out, 'r.json');
  const r = await cli(['check', '--format', 'github', '--report', report], { cwd: dir, fakes: true, env: { GITHUB_STEP_SUMMARY: summary } });
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stderr, /^notice: the step summary cannot be written \(EISDIR\)$/m);
  assert.ok(!r.stderr.includes(out) && !r.stdout.includes(out));
  assert.deepEqual(reportErrors(JSON.parse(readFileSync(report, 'utf8'))), []);
  assert.match(r.stderr, /square2: ok \(.*\)\n$/, 'the closing line comes last');
});

test('a report that cannot be written is S2-TOOL, exit 2, and no closing line says ok', async () => {
  const dir = copyMiniRepoV2();
  const out = tempDir('square2-cli-noreport-');
  const r = await cli(['check', '--report', out], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-TOOL\] cannot write square2-cli-noreport-[^ ]+ \((EISDIR|ENOTEMPTY|EEXIST)\) — Instead: /m);
  assert.doesNotMatch(r.stderr, /square2: ok/);
  assert.deepEqual(readdirSync(out), [], 'the directory is left as it was');
  assert.ok(!readdirSync(join(out, '..')).some((n) => n.startsWith(`.${out.split('/').pop()}`)), 'no temporary file of this report beside it');
});

test('with --json the diagnostics go to standard error and standard output holds nothing', async () => {
  const repo = simpleRepo();
  const explain = await cli(['explain', '--guardrail', 'S2-NOPE', '--json'], { cwd: repo.root });
  assert.equal(explain.code, 2);
  assert.equal(explain.stdout, '');
  assert.match(explain.stderr, /^\[S2-USAGE\] the model has no guardrail "S2-NOPE"/);
  const both = await cli(['impact', '--base', 'HEAD', '--json', '--run', 'hermetic'], { cwd: repo.root });
  assert.equal(both.code, 2);
  assert.equal(both.stdout, '');
  assert.match(both.stderr, /^\[S2-USAGE\] impact prints the selection as JSON or runs it, not both/);
  const none = await cli(['impact', '--json'], { cwd: repo.root });
  assert.equal(none.stdout, '');
  assert.match(none.stderr, /^\[S2-USAGE\] impact needs a base or the changed paths/);
});

test('get reads the policy through the model layer: a policy file that is a link is S2-MODEL', async () => {
  const repo = simpleRepo();
  const elsewhere = join(tempDir('square2-cli-getlink-'), 'policy.json');
  writeFileSync(elsewhere, readFileSync(join(repo.root, '.square2', 'policy.json')));
  unlinkSync(join(repo.root, '.square2', 'policy.json'));
  symlinkSync(elsewhere, join(repo.root, '.square2', 'policy.json'));
  const r = await cli(['get', 'branch'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(`${r.stdout}${r.stderr}`, /^\[S2-MODEL\] /m);
  assert.doesNotMatch(r.stdout, /^main$/m);
});

test('judge that ends with exit 2 leaves standard output empty and puts its diagnostics on standard error', async () => {
  const repo = simpleRepo();
  for (const args of [['judge', '--base', 'f'.repeat(40)], ['judge', '--base', 'HEAD', '--head', 'no-such-branch'], ['judge', '--base', 'HEAD', '--report', 'no/dir/r.json']]) {
    const r = await cli(args, { cwd: repo.root });
    assert.equal(r.code, 2, shown(r));
    assert.equal(r.stdout, '', shown(r));
    assert.match(r.stderr, /^\[S2-(HISTORY|TOOL)\] /m, shown(r));
  }
});

test('check writes its report also for an exit 2 before the pipeline: a base that does not resolve, a tampered copy', async () => {
  const repo = simpleRepo();
  const path = join(tempDir('square2-cli-failreport-'), 'r.json');
  const r = await cli(['check', '--base', 'f'.repeat(40), '--only', 'S2-*', '--report', path], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(reportErrors(doc), []);
  assert.equal(doc.exit_code, 2);
  assert.deepEqual(doc.plan, { mode: 'only', only: ['S2-*'], guardrails: [] });
  assert.match(doc.diagnostics[0], /^\[S2-HISTORY\] /);
  const tampered = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  const path2 = join(tempDir('square2-cli-failreport-'), 'r.json');
  const t = await cli(['check', '--report', path2], { cwd: tampered.root });
  assert.equal(t.code, 2, shown(t));
  assert.match(JSON.parse(readFileSync(path2, 'utf8')).diagnostics[0], /^\[S2-VENDOR\] /);
});

test('impact --base with an invalid model prints each S2-MODEL line once', async () => {
  const repo = impactRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, '.square2', 'guardrails.json'), '{');
  const before = snapshot(repo.root);
  const r = await cli(['impact', '--base', base], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.length > 0);
  for (const l of lines) assert.equal((l.match(/\[S2-MODEL\]/g) ?? []).length, 1, l);
  assert.equal(new Set(lines).size, lines.length);
  assert.deepEqual(snapshot(repo.root), before);
});
