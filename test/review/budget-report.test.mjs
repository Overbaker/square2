import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../../src/issues/github.mjs';
import { DEFAULT_JOBS, budgetConfig } from '../../src/issues/budget.mjs';
import { gateItems, publish } from '../../src/issues/publish.mjs';
import { StateIssue } from '../../src/issues/state.mjs';
import { FakeGitHub } from '../support/review-github.mjs';
import { checkReport, reportFinding } from '../support/review-repo.mjs';

test('3: gate publishing never writes the state issue body; first runs adopt the lowest state issue', async () => {
  const fake = new FakeGitHub();
  const gh = createGitHub({ token: 't', repo: fake.repo, fetch: fake.fetch });
  const report = checkReport({ findings: [1, 2, 3].map((i) => reportFinding({ guardrail: 'S2-X', path: `src/${i}.ts`, line: 1, message: 'm', fingerprint: String(i).repeat(64) })) });
  const state = new StateIssue(gh, { bodyWriter: false });
  await publish({ gh, state, run: { kind: 'gate', inputId: 'gate-1', branch: 'main', sha: report.head_sha }, items: gateItems(report), cap: 1, notify: ['alice'] });
  const st = /** @type {any} */ (fake.issues.find((i) => i.labels.includes('square2-state')));
  assert.ok(st.comments.some((/** @type {any} */ c) => c.body.includes('square2:overflow:gate-1')), 'overflow list is a comment');
  assert.ok(st.comments.some((/** @type {any} */ c) => c.body.includes('square2:digest:gate-1')));
  assert.deepEqual(fake.log.filter((l) => l.startsWith(`update #${st.number}`)), [], 'no PATCH of the state issue');
  await assert.rejects(state.write({ last_reviewed_sha: 'b'.repeat(40), published_input_ids: [] }), /may not write the state issue body/);

  const race = new FakeGitHub();
  const rgh = createGitHub({ token: 't', repo: race.repo, fetch: race.fetch });
  const create = rgh.createIssue;
  let first = 0;
  rgh.createIssue = async (i) => {
    if (i.labels.includes('square2-state') && first === 0) first = race.seed({ title: i.title, body: i.body, labels: [...i.labels] }).number;
    return create(i);
  };
  const adopted = await new StateIssue(rgh, { bodyWriter: false }).ensure();
  assert.equal(adopted.number, first, 'the lower-numbered state issue (created concurrently) is adopted');
});

test('9: budget counts one job per run unless the config says otherwise', () => {
  assert.deepEqual(DEFAULT_JOBS, {});
  assert.deepEqual(budgetConfig({}).jobs, {});
  assert.deepEqual(budgetConfig({ budget: { jobs: { 'x.yml': 3 } } }).jobs, { 'x.yml': 3 });
});
