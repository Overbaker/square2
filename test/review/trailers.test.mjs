import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGitHub } from '../../src/issues/github.mjs';
import { LABEL, publish } from '../../src/issues/publish.mjs';
import { StateIssue } from '../../src/issues/state.mjs';
import { changeIdOf, groupCommits, validChangeId } from '../../src/review/group.mjs';
import { reviewConfig, stripTrailers } from '../../src/review/prepare.mjs';
import { REDACTED } from '../../src/review/render.mjs';
import { parseTrailers, redactTrailerValues, safeTrailers } from '../../src/review/trailers.mjs';
import { FakeGitHub } from '../support/review-github.mjs';
import { cleanup, reviewCli, reviewSettings, shown, tempDir } from '../support/review-repo.mjs';
import { NOW, TOKEN, datedRepo } from '../support/review-e-repo.mjs';

after(cleanup);

const sha = (/** @type {string} */ c) => c.repeat(40);
/** @param {FakeGitHub} fake */
const client = (fake) => createGitHub({ token: 't', repo: fake.repo, fetch: fake.fetch });

test('stripTrailers keeps subject and body, only allow-listed trailers, redacted', () => {
  const keep = ['Co-Authored-By', 'X-Writers', 'X-Change'];
  const m = `fix: crash\r\n\r\nBody line one.\r\nKey: value inside prose stays.\r\n\r\nCo-Authored-By: Claude <c@example.invalid>\r\nX-Writers: ${TOKEN}\r\nX-Change: Not_An_Id\r\nSigned-off-by: Dev <d@example.invalid>\r\nFixes-Commit: abcdef1\r\nX-Private: internal-ticket-77\r\n`;
  assert.equal(stripTrailers(m, keep, ['X-Change']), `fix: crash\n\nBody line one.\nKey: value inside prose stays.\n\nCo-Authored-By: Claude <c@example.invalid>\nX-Writers: ${REDACTED}`);
  assert.equal(stripTrailers('feat: x\n\nbody\n\nSigned-off-by: a\nX-Other: b', keep), 'feat: x\n\nbody', 'an emptied trailer paragraph goes');
  assert.equal(stripTrailers('feat: x\n\nNote: not a trailer block\nbecause this line is prose', keep), 'feat: x\n\nNote: not a trailer block\nbecause this line is prose');
  assert.equal(stripTrailers('feat: only a subject', keep), 'feat: only a subject');
  assert.equal(stripTrailers('fix: x\n\nFixes-Commit: abcdef1', ['Fixes-Commit']), 'fix: x\n\nFixes-Commit: abcdef1', 'kept only when listed');
});

test('provenance trailers are configurable, shown and redacted', () => {
  const review = reviewSettings({ trailers: { author: ['X-Writers'], change_id: ['X-Change'], provenance: ['X-Reviewers'] } });
  assert.deepEqual(reviewConfig(review).errors, []);
  const c = reviewConfig(review).config;
  assert.deepEqual(c.provenance_trailers, ['X-Reviewers']);
  const keys = [...(c.author_trailers ?? []), ...(c.change_id_trailers ?? []), ...(c.provenance_trailers ?? [])];
  assert.deepEqual(keys, ['X-Writers', 'X-Change', 'X-Reviewers']);
  const trailers = safeTrailers(parseTrailers(`fix: x\n\nX-Writers: codex\nX-Change: c-1\nX-Reviewers: gemini, ${TOKEN}\nX-Other: no`), keys, c.change_id_trailers);
  assert.deepEqual(trailers.map((t) => t.key), ['X-Writers', 'X-Change', 'X-Reviewers']);
  assert.deepEqual(trailers.find((t) => t.key === 'X-Change'), { key: 'X-Change', value: 'c-1' });
  assert.deepEqual(trailers.find((t) => t.key === 'X-Reviewers'), { key: 'X-Reviewers', value: REDACTED });
});

test('only plain change ids group commits or are kept', () => {
  for (const v of ['add-cache', 'a', 'x1-y2', `${'a-'.repeat(15)}b`]) assert.equal(validChangeId(v), true, v);
  for (const v of ['Add-Cache', 'add_cache', 'add--cache', '-add', 'add-', 'a.b', `${'a-'.repeat(16)}b`, 'a'.repeat(65), 'sk-proj-abcdefghijklmnopqrstuvwxyz0123']) assert.equal(validChangeId(v), false, v);
  const commit = { message: `feat: x\n\nX-Change: ${'a'.repeat(65)}`, paths: ['apps/a.ts'] };
  assert.equal(changeIdOf(commit, undefined, ['X-Change']), null);
  const [g] = groupCommits({ commits: [{ sha: sha('a'), parents: [], author: 't', date: '', ...commit }], merges: new Map(), riskPaths: [], changeIdTrailers: ['X-Change'] });
  assert.equal(g.id, `commit:${sha('a')}`);
  assert.deepEqual(safeTrailers(parseTrailers('fix: y\n\nX-Change: Not_An_Id'), ['X-Change'], ['X-Change']), [], 'an invalid change id is never shown');
});

test('context.json never holds raw trailer values, on the reviewed and the budget-skip path', async () => {
  for (const extra of [{}, { max_input_tokens: 1 }]) {
    const r = datedRepo({ review: reviewSettings({ trailers: { author: ['X-Writers'], change_id: ['X-Change'] }, ...extra }), files: { 'src/a.ts': 'export const a = 1;\n' } });
    r.put('src/a.ts', 'export const a = 2;\n');
    r.commit(`fix: a\n\nX-Writers: codex, ${TOKEN}\nX-Change: ${TOKEN}\nX-Private: ${TOKEN}\nX-Note: hidden-value`, '2026-11-20T06:00:00Z');
    const out = join(tempDir('square2-trailers-ctx-'), 'ctx');
    const p = await reviewCli(['review', 'prepare', '--branch', 'main', '--out', out], { cwd: r.root, env: {}, now: NOW });
    assert.equal(p.code, 0, shown(p));
    const text = readFileSync(join(out, 'context.json'), 'utf8');
    const context = JSON.parse(text);
    const budget = 'max_input_tokens' in extra;
    assert.equal(context.skip_kind ?? 'reviewed', budget ? 'budget' : 'reviewed');
    assert.ok(!text.includes(TOKEN.slice(4, 30)), `no secret in context.json (${budget ? 'budget' : 'reviewed'})`);
    if (!budget) {
      assert.deepEqual(context.commits.at(-1).trailers, [{ key: 'X-Writers', value: REDACTED }]);
      assert.ok(!context.commits.at(-1).message.includes('hidden-value') || context.commits.at(-1).message.includes('X-Note: hidden-value'), 'only secret-shaped values are rewritten in the message');
    }
  }
  assert.equal(redactTrailerValues(`fix: a\n\nbody ${'x'}\n\nX-A: ok\nX-B: ${TOKEN}`), `fix: a\n\nbody x\n\nX-A: ok\nX-B: ${REDACTED}`);
});

test('the issue list keeps the author login of every issue', async () => {
  const fake = new FakeGitHub();
  fake.userLogin = 'square2-bot';
  const forged = fake.seed({ title: 'forged', body: '', labels: ['square2'], author: 'mallory' });
  const gh = client(fake);
  const issue = (await gh.listIssues(LABEL)).find((i) => i.number === forged.number);
  assert.equal(issue?.author, 'mallory', 'toIssue keeps the author login');
});

test('the recovery cap counts every issue the run created on an earlier attempt', async () => {
  const fake = new FakeGitHub();
  const gh = client(fake);
  const state = new StateIssue(gh);
  const item = (/** @type {string} */ k) => ({ key: k.repeat(64), kind: /** @type {'review'} */ ('review'), title: `finding ${k}`, body: 'b', labels: ['square2', 'square2:review', 'sev:minor'], label: 'Minor', commit: sha('f'), seen: 's' });
  await publish({ gh, state, run: { kind: 'review', inputId: 'run-x', branch: 'main', sha: sha('f') }, items: [item('1'), item('2')], cap: 2, notify: [] });
  const again = await publish({ gh, state, run: { kind: 'review', inputId: 'run-x', branch: 'main', sha: sha('f') }, items: [item('1'), item('2'), item('3')], cap: 3, notify: [] });
  assert.deepEqual([again.created, again.overflow.length], [3, 0], 'two findings from the first attempt plus this one');
  const full = await publish({ gh, state, run: { kind: 'review', inputId: 'run-x', branch: 'main', sha: sha('f') }, items: [item('1'), item('2'), item('3'), item('4')], cap: 3, notify: [] });
  assert.deepEqual([full.created, full.overflow.map((o) => o.key)], [3, ['4'.repeat(64)]], 'the cap is already used by the findings of the run');
});
