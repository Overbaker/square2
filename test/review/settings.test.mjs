import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownFamilyEnv } from '../../src/cli/review-cmd.mjs';
import { SecretError, capChecked, renderOverflow, renderReviewIssue, renderSeenAgain } from '../../src/review/render.mjs';
import { findingKey } from '../../src/review/validate.mjs';
import { snapshot } from '../support/cli-fixture.mjs';
import { writeRunArtifacts } from '../support/review-artifacts.mjs';
import { FakeGitHub } from '../support/review-github.mjs';
import { checkReport, cleanup, reportFinding, reviewCli, reviewPolicy, reviewRepo, reviewSettings, shown, tempDir } from '../support/review-repo.mjs';
import { GH, NOW, REPO, TOKEN, datedRepo, fakeCodex, runEnv } from '../support/review-e-repo.mjs';

after(cleanup);

const sha = (/** @type {string} */ c) => c.repeat(40);

/**
 * A transport that counts its calls and never answers.
 * @returns {{ fetch: typeof fetch, calls: string[] }}
 */
function countingNetwork() {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    fetch: async (input) => {
      calls.push(String(input));
      throw new Error('a test reached the network');
    },
  };
}

test('SQ2_REVIEW_MODEL applies only to the selected reviewer\'s family', () => {
  const reviewers = [{ family: 'openai', model: 'gpt-review' }, { family: 'google', model: 'gemini-review' }];
  let stderr = '';
  const io = (/** @type {Record<string, string>} */ env) => /** @type {any} */ ({ env, stderr: (/** @type {string} */ t) => { stderr += t; } });
  const alternate = { reviewer: reviewers[1], reviewers };
  assert.equal(ownFamilyEnv(alternate, 'SQ2_REVIEW_MODEL', io({ SQ2_REVIEW_MODEL: 'gpt-review' })), undefined);
  assert.match(stderr, /SQ2_REVIEW_MODEL=gpt-review is not a google deployment \(the selected reviewer\); ignored/);
  assert.equal(ownFamilyEnv(alternate, 'SQ2_REVIEW_FALLBACK_MODEL', io({ SQ2_REVIEW_FALLBACK_MODEL: 'gemini-2' })), 'gemini-2');
  assert.equal(ownFamilyEnv({ reviewer: reviewers[0], reviewers }, 'SQ2_REVIEW_MODEL', io({ SQ2_REVIEW_MODEL: 'gpt-review' })), 'gpt-review');
  assert.equal(ownFamilyEnv({ reviewer: reviewers[0], reviewers }, 'SQ2_REVIEW_MODEL', io({})), undefined);
});

test('fix 2 end to end: the variable naming the primary does not force it when an alternate was selected', async () => {
  const r = datedRepo({
    review: reviewSettings({
      language: 'en',
      reviewers: [{ family: 'openai', provider: 'azure', model: 'gpt-review' }, { family: 'google', provider: 'azure', model: 'gemini-review' }],
      trailers: { author: ['Co-Authored-By', 'X-Writers'], change_id: ['X-Change'] },
    }),
    files: { 'src/db.ts': 'export const a = 1;\n' },
  });
  r.put('src/cache.ts', 'export const cacheKey = (id: string) => id;\n');
  r.commit('feat: cache\n\nCo-Authored-By: Claude Opus <noreply@example.invalid>\nX-Writers: codex\nX-Change: add-cache', '2026-11-20T05:00:00Z');
  const codex = fakeCodex();
  const fake = new FakeGitHub();
  const ctxDir = join(tempDir('square2-settings-ctx-'), 'square2-review');
  const p = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', ctxDir], { cwd: r.root, env: GH, fake, now: NOW });
  assert.equal(p.code, 0, shown(p));
  const context = JSON.parse(readFileSync(join(ctxDir, 'context.json'), 'utf8'));
  const run = await reviewCli(['review', 'run', '--context', ctxDir, '--out', join(ctxDir, '..', 'square2-analysis')], { cwd: r.root, env: runEnv(codex.bin, { SQ2_REVIEW_MODEL: 'gpt-review', SQ2_REVIEW_FALLBACK_MODEL: 'gpt-review' }), now: NOW });
  assert.deepEqual(context.author_families, ['anthropic', 'openai']);
  assert.deepEqual(context.reviewer, { family: 'google', provider: 'azure', model: 'gemini-review' });
  assert.equal(run.code, 0, shown(run));
  assert.match(run.stderr, /SQ2_REVIEW_MODEL=gpt-review is not a google deployment/);
  const observed = readFileSync(join(codex.dir, 'observed.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(observed.map((o) => o.model), ['gemini-review']);
});

test('fix 10: unknown review keys are [S2-MODEL] lines naming the key, through the command line', async () => {
  const repo = reviewRepo({ review: reviewSettings({ trailers: { author_trailer: ['X-Writers'], change_ids: ['X-Change'] } }) });
  const r = await reviewCli(['review', 'prepare', '--branch', 'main'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.deepEqual(r.stdout.trim().split('\n'), [
    '[S2-MODEL] .square2/review.json /trailers/author_trailer is not an allowed property — Instead: fix the entry so that it matches schemas/model.v2.json',
    '[S2-MODEL] .square2/review.json /trailers/change_ids is not an allowed property — Instead: fix the entry so that it matches schemas/model.v2.json',
  ]);
  const notMap = await reviewCli(['review', 'prepare', '--branch', 'main'], { cwd: reviewRepo({ review: reviewSettings({ trailers: 'x' }) }).root });
  assert.equal(notMap.code, 2, shown(notMap));
  assert.match(notMap.stdout, /^\[S2-MODEL\] \.square2\/review\.json \/trailers /);
  const good = reviewRepo({ review: reviewSettings({ trailers: { author: ['X-Writers'] } }) });
  const ok = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', join(tempDir('square2-settings-ok-'), 'ctx')], { cwd: good.root, now: NOW });
  assert.equal(ok.code, 0, shown(ok));
  assert.doesNotMatch(ok.stdout, /S2-MODEL/);
});

test('secrets straddling a cap are rejected before truncation', () => {
  assert.throws(() => capChecked(`${'a '.repeat(10)}${TOKEN}`, 5), SecretError);
  assert.equal(capChecked('plain text', 5), 'plain… [truncated 5 characters]');
  const f = { severity: 'Major', path: 'src/a.ts', line: 1, title: 't', failure_case: `${'y'.repeat(3990)} ${TOKEN}`, suggestion: 's' };
  assert.throws(() => renderReviewIssue(f, { range: { to_sha: sha('b') } }), SecretError);
  assert.throws(() => renderSeenAgain({ failure_case: f.failure_case }, { range: { to_sha: sha('b') }, commit: sha('b') }), SecretError);
});

test('the overflow note shows the configured cap', () => {
  const note = renderOverflow({ inputId: 'i', overflow: [{ key: sha('a'), title: 't', label: 'Major' }], cap: 10 });
  assert.match(note, /max_new_issues_per_run \(10\)/);
  assert.match(renderOverflow({ inputId: 'i', overflow: [], cap: 4 }), /max_new_issues_per_run \(4\)/);
});

test('auth.md states the family rule for SQ2_REVIEW_MODEL', () => {
  const auth = readFileSync(join(REPO, 'docs', 'auth.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(auth, /overrides the model only when it belongs to the selected reviewer's family/);
  assert.match(auth, /otherwise it is ignored with a notice/);
});

test('the settings of prepare come from review.json and policy.json: every key reaches the context', async () => {
  const r = datedRepo({
    policy: reviewPolicy({ generated: ['gen/**'] }),
    review: reviewSettings({
      reviewers: [{ family: 'google', provider: 'azure', model: 'gem-a' }],
      risk_paths: ['src/db/**'],
      exclude: ['vendor/**'],
      max_findings: 7,
      max_input_tokens: 150000,
      max_calls_per_run: 3,
      language: 'zh',
      triage_patterns: ['retry loops without a bound are known noise'],
      trailers: { author: ['X-Writers'], change_id: ['X-Change'], provenance: ['X-Reviewers'] },
    }),
    files: { 'src/db/a.ts': 'export const a = 1;\n' },
  });
  r.put('src/db/a.ts', 'export const a = 2;\n');
  r.put('gen/out.ts', 'export const g = 1;\n');
  r.put('vendor/v.ts', 'export const v = 1;\n');
  r.put('src/other.ts', 'export const o = 1;\n');
  r.commit('feat: cache\n\nX-Writers: codex\nX-Change: add-cache\nX-Reviewers: gemini\nX-Private: hidden-value', '2026-11-20T05:00:00Z');
  const out = join(tempDir('square2-settings-prep-'), 'ctx');
  const p = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', out], { cwd: r.root, now: NOW });
  assert.equal(p.code, 0, shown(p));
  const context = JSON.parse(readFileSync(join(out, 'context.json'), 'utf8'));
  assert.deepEqual(context.excluded.map((/** @type {any} */ e) => e.path), ['gen/out.ts', 'vendor/v.ts'], 'policy.generated plus review.exclude');
  const diff = readFileSync(join(out, context.prompt_suffix_file), 'utf8');
  assert.ok(!diff.includes('export const g = 1') && !diff.includes('export const v = 1'), 'skipped paths reach no prompt');
  assert.ok(diff.includes('export const o = 1'));
  assert.deepEqual(context.reviewer, { family: 'google', provider: 'azure', model: 'gem-a' }, 'reviewers');
  assert.equal(context.same_family, false);
  assert.deepEqual(context.author_families, ['openai'], 'trailers.author');
  assert.deepEqual(context.groups.map((/** @type {any} */ g) => g.id), ['change:add-cache'], 'trailers.change_id');
  assert.equal(context.groups[0].risk, true, 'risk_paths');
  assert.deepEqual(context.commits.at(-1).trailers.map((/** @type {any} */ t) => t.key), ['X-Writers', 'X-Change', 'X-Reviewers'], 'trailers.provenance');
  assert.ok(!JSON.stringify(context).includes('hidden-value'));
  assert.deepEqual(context.caps, { max_findings: 7, max_input_tokens: 150000, max_calls_per_run: 3 });
  assert.equal(context.language, 'zh', 'language');
  assert.match(readFileSync(join(out, context.prompt_prefix_file), 'utf8'), /- retry loops without a bound are known noise/, 'triage_patterns');
});

/**
 * A finding that the stubbed validator publishes.
 * @param {Record<string, any>} over
 */
function finding(over = {}) {
  const f = { severity: 'Major', path: 'src/a.ts', line: 10, side: 'RIGHT', title: 'Race between writer and reader', body: 'b', failure_case: 'two requests interleave', suggestion: 'lock', enclosing_symbol: 'write', mechanizable: false, ...over };
  return { ...f, key: findingKey(f) };
}

test('the settings of publish come from review.json: price, notify, max_new_issues_per_run and budget false', async () => {
  const repo = reviewRepo({ review: reviewSettings({ price: { input: 2, cached: 1, output: 4, currency: 'EUR' }, notify: ['alice'], max_new_issues_per_run: 1, budget: false }) });
  const art = writeRunArtifacts(tempDir('square2-settings-pub-'), { from_sha: sha('a'), to_sha: sha('b'), branch: 'main' });
  writeFileSync(join(art.analysis, 'usage.json'), JSON.stringify({ model_used: 'gpt-test', attempts: [{ model: 'gpt-test', exit_code: 0 }], usage: { input: 1000000, cached: 0, output: 0 } }));
  const fake = new FakeGitHub();
  const review = { validate: async () => ({ ok: true, language: 'en', published: [finding(), finding({ title: 'Second defect in the reader', line: 20 })], demoted: [], questions: [], suggestions: [] }) };
  const gitOps = { liveHead: async () => sha('b'), isAncestor: async () => true };
  const r = await reviewCli(['review', 'publish', '--context', art.context, '--analysis', art.analysis], { cwd: repo.root, env: GH, fake, review, gitOps, now: NOW });
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stdout, /^created #\d+ Major /m);
  assert.match(r.stdout, /overflow: 1 finding\(s\) listed on the state issue/, 'max_new_issues_per_run');
  assert.doesNotMatch(r.stdout, /^budget:/m, 'budget false');
  const state = /** @type {any} */ (fake.issues.find((i) => i.labels.includes('square2-state')));
  const digest = state.comments.find((/** @type {any} */ c) => c.body.includes('square2:digest:'));
  assert.match(digest.body, /estimated cost 2 EUR/, 'price');
  assert.match(digest.body, /@alice/, 'notify');
});

test('skip_note of review.json: a budget skip leaves a note on the state issue', async () => {
  const repo = reviewRepo({ review: reviewSettings({ skip_note: true }) });
  const dir = join(tempDir('square2-settings-skip-'), 'ctx');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'context.json'), JSON.stringify({ schema_version: 2, skip: true, skip_kind: 'budget', reason: 'no group fits', range: { from_sha: sha('a'), to_sha: sha('c'), branch_or_pr: 'branch:main' }, branch: 'main' }));
  const fake = new FakeGitHub();
  const r = await reviewCli(['review', 'publish', '--context', dir], { cwd: repo.root, env: GH, fake, now: NOW });
  assert.equal(r.code, 0, shown(r));
  const state = /** @type {any} */ (fake.issues.find((i) => i.labels.includes('square2-state')));
  assert.ok(state.comments.some((/** @type {any} */ c) => c.body.includes(`square2:skip:${sha('c')}`)));
});

test('Old setting: review.json with the key escapes is [S2-MODEL] naming the key, for check and for the review', async () => {
  const repo = reviewRepo({ review: reviewSettings({ escapes: { enabled: true } }) });
  const line = '[S2-MODEL] .square2/review.json /escapes is not an allowed property — Instead: fix the entry so that it matches schemas/model.v2.json';
  const check = await reviewCli(['check'], { cwd: repo.root });
  assert.equal(check.code, 2, shown(check));
  assert.ok(check.stdout.split('\n').includes(line), shown(check));
  const prepare = await reviewCli(['review', 'prepare', '--branch', 'main'], { cwd: repo.root });
  assert.equal(prepare.code, 2, shown(prepare));
  assert.equal(prepare.stdout, `${line}\n`);
});

test('a model with a diagnostic: every command that reads it prints the lines and exits 2 before anything else', async () => {
  const repo = reviewRepo({ review: reviewSettings({ max_findings: 0 }) });
  const art = writeRunArtifacts(tempDir('square2-settings-bad-'), { from_sha: sha('a'), to_sha: sha('b'), branch: 'main' });
  const out = join(tempDir('square2-settings-bad-out-'), 'ctx');
  const before = snapshot(repo.root);
  for (const args of [
    ['review', 'prepare', '--branch', 'main', '--out', out],
    ['review', 'validate', '--context', art.context, '--analysis', art.analysis, '--out', join(out, 'review.json')],
    ['review', 'publish', '--context', art.context, '--analysis', art.analysis],
    ['publish-gate', '--report', 'missing.json', '--branch', 'main'],
    ['budget'],
  ]) {
    const net = countingNetwork();
    const r = await reviewCli(args, { cwd: repo.root, env: GH, fetch: net.fetch, review: { prepare: async () => { throw new Error('prepare ran'); }, validate: async () => { throw new Error('validate ran'); } } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-MODEL\] \.square2\/review\.json \/max_findings /, args.join(' '));
    assert.equal(r.stdout.trim().split('\n').length, 1, args.join(' '));
    assert.deepEqual(net.calls, [], `${args.join(' ')}: no network call`);
    assert.equal(existsSync(out), false, args.join(' '));
  }
  assert.deepEqual(snapshot(repo.root), before);
});

test('without review.json: prepare names reviewers in .square2/review.json; publish-gate and budget use the defaults', async () => {
  const repo = reviewRepo({ review: null });
  const out = join(tempDir('square2-settings-none-'), 'ctx');
  const p = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', out], { cwd: repo.root, now: NOW });
  assert.equal(p.code, 2, shown(p));
  assert.match(p.stdout, /^\[S2-REVIEW-PREPARE\] review config: no reviewer configured \(reviewers in \.square2\/review\.json\) — Instead: fix the range or the review settings in \.square2\/review\.json\n$/);
  assert.equal(existsSync(join(out, 'context.json')), false);

  writeFileSync(join(repo.root, 'report.json'), JSON.stringify(checkReport({ findings: [reportFinding({ fingerprint: 'f'.repeat(64) })] })));
  const fake = new FakeGitHub();
  const gate = await reviewCli(['publish-gate', '--report', 'report.json', '--branch', 'main'], { cwd: repo.root, env: GH, fake, now: NOW });
  assert.equal(gate.code, 0, shown(gate));
  assert.match(gate.stdout, /^created #1 S2-DEP-X S2-DEP-X: banned import$/m);
  assert.match(gate.stdout, /published: 1 change\(s\), 1 created, digest posted/);
  const issue = /** @type {any} */ (fake.issues.find((i) => i.labels.includes('square2:gate')));
  assert.match(issue.body, /\*\*Rule:\*\*/, 'language en by default');

  const budget = await reviewCli(['budget'], { cwd: repo.root, env: GH, fake: new FakeGitHub(), now: NOW });
  assert.equal(budget.code, 0, shown(budget));
  assert.match(budget.stdout, /^budget: 0 minutes month-to-date, threshold 480$/m, 'the default of 600 minutes a month');
});
