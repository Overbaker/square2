import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { loadModel } from '../../src/model/load.mjs';
import { authorFamilies, selectReviewer } from '../../src/review/family.mjs';
import { changeIdOf, groupCommits } from '../../src/review/group.mjs';
import { reviewConfig } from '../../src/review/prepare.mjs';
import { cleanup, reviewRepo, reviewSettings, tempDir } from '../support/review-repo.mjs';
import { REPO, g } from '../support/review-e-repo.mjs';

after(cleanup);

const TRAILERS = ['Co-Authored-By', 'X-Writers'];

/** @param {string} subject @param {[string, string][]} trailers */
const msg = (subject, trailers) => (trailers.length === 0 ? subject : `${subject}\n\n${trailers.map(([k, v]) => `${k}: ${v}`).join('\n')}`);

test('P1: author families are the union over every configured trailer', () => {
  const writer = fc.constantFrom(['Claude Opus <noreply@example.invalid>', 'anthropic'], ['codex', 'openai'], ['GPT-5', 'openai'], ['Gemini', 'google'], ['agy', 'google'], ['antigravity', 'google'], ['Some Human <h@example.invalid>', null]);
  const key = fc.constantFrom('Co-Authored-By', 'co-authored-by', 'X-Writers', 'x-writers', 'X-Other', 'Signed-off-by');
  fc.assert(fc.property(fc.array(fc.array(fc.tuple(key, writer), { maxLength: 5 }), { minLength: 1, maxLength: 4 }), (commits) => {
    const messages = commits.map((ts) => ({ message: msg('feat: x', ts.map(([k, [v]]) => [k, v])) }));
    const want = new Set();
    for (const ts of commits) for (const [k, [, fam]] of ts) if (fam && TRAILERS.some((t) => t.toLowerCase() === k.toLowerCase())) want.add(fam);
    assert.deepEqual(authorFamilies(messages, undefined, TRAILERS), [...want].sort());
    const one = commits.flatMap((ts) => ts.map(([k, [v]]) => ({ message: msg('feat: y', [[k, v]]) })));
    const union = new Set(one.flatMap((c) => authorFamilies([c], undefined, TRAILERS)));
    assert.deepEqual(authorFamilies(messages, undefined, TRAILERS), [...union].sort());
  }), { numRuns: 200 });
  fc.assert(fc.property(fc.array(fc.tuple(key, writer), { maxLength: 4 }), (rest) => {
    const m = msg('feat: z', [...rest.map(([k, [v]]) => /** @type {[string, string]} */ ([k, v])), ['X-Writers', 'codex']]);
    assert.ok(authorFamilies([{ message: m }], undefined, TRAILERS).includes('openai'));
  }), { numRuns: 100 });
});

test('P1 scenario: codex-written code committed by Claude', () => {
  const commit = { message: msg('feat: planner', [['Co-Authored-By', 'Claude Opus <noreply@example.invalid>'], ['X-Writers', 'codex']]) };
  const fams = authorFamilies([commit], undefined, TRAILERS);
  assert.deepEqual(fams, ['anthropic', 'openai']);
  assert.deepEqual(authorFamilies([commit]), ['anthropic'], 'default: Co-Authored-By only');
  assert.deepEqual(authorFamilies([{ message: msg('x', [['X-Writers', 'codex, gemini']]) }], undefined, TRAILERS), ['google', 'openai']);
  const openaiOnly = selectReviewer([{ family: 'openai', model: 'a' }], fams);
  assert.equal(openaiOnly.sameFamily, true);
  const withGoogle = selectReviewer([{ family: 'openai', model: 'a' }, { family: 'google', model: 'g' }], fams);
  assert.deepEqual(withGoogle, { reviewer: { family: 'google', model: 'g' }, sameFamily: false });
});

test('P2: a change-id trailer decides the group even without openspec paths', () => {
  const id = fc.stringMatching(/^[a-z][a-z0-9]{0,6}(-[a-z0-9]{1,6}){0,2}$/);
  const commit = fc.record({
    change: fc.option(id, { nil: undefined }),
    paths: fc.array(fc.constantFrom('apps/a.ts', 'src/b.ts', 'openspec/changes/other-change/tasks.md', 'docs/c.md'), { minLength: 1, maxLength: 3 }),
    subject: fc.constantFrom('feat: a', 'fix: b', 'work on change some-thing', 'chore'),
  });
  fc.assert(fc.property(fc.array(commit, { minLength: 1, maxLength: 6 }), (cs) => {
    const commits = cs.map((c, i) => ({ sha: `${i}`.padStart(40, '0'), parents: [], author: 't', date: '', message: msg(c.subject, c.change ? [['X-Change', c.change]] : []), paths: c.paths }));
    const groups = groupCommits({ commits, merges: new Map(), riskPaths: [], changeIdTrailers: ['X-Change'] });
    const plain = groupCommits({ commits, merges: new Map(), riskPaths: [] });
    commits.forEach((c, i) => {
      const g = groups.find((x) => x.commits.includes(c.sha));
      const change = cs[i].change;
      if (change) assert.equal(g?.id, `change:${change}`);
      else assert.equal(g?.id, plain.find((x) => x.commits.includes(c.sha))?.id, 'without a trailer the grouping is unchanged');
    });
  }), { numRuns: 200 });
});

test('P2 scenario: a code-only commit joins its change group', () => {
  const commit = { message: msg('feat: endpoint', [['X-Change', 'add-cache']]), paths: ['apps/api/x.ts'] };
  assert.equal(changeIdOf(commit, undefined, ['X-Change']), 'add-cache');
  assert.equal(changeIdOf(commit), null, 'not configured: no trailer grouping');
  const [g] = groupCommits({ commits: [{ sha: 'a'.repeat(40), parents: [], author: 't', date: '', ...commit }], merges: new Map(), riskPaths: [], changeIdTrailers: ['x-change'] });
  assert.equal(g.id, 'change:add-cache');
  assert.equal(g.kind, 'change');
});

test('review config: trailers.author and trailers.change_id of review.json', async () => {
  const base = reviewSettings();
  const d = reviewConfig(base);
  assert.deepEqual(d.errors, []);
  assert.deepEqual(d.config.author_trailers, ['Co-Authored-By']);
  assert.deepEqual(d.config.change_id_trailers, []);
  const c = reviewConfig({ ...base, trailers: { author: ['Co-Authored-By', 'X-Writers'], change_id: ['X-Change'] } });
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.config.author_trailers, ['Co-Authored-By', 'X-Writers']);
  assert.deepEqual(c.config.change_id_trailers, ['X-Change']);
  const badKey = await loadModel(reviewRepo({ review: { ...base, trailers: { author: ['bad key'] } } }).root, { today: '2026-11-20' });
  assert.equal(badKey.diagnostics.length, 1, badKey.diagnostics.join('\n'));
  assert.match(badKey.diagnostics[0], /^\[S2-MODEL\] \.square2\/review\.json \/trailers\/author\/0 /);
  const notMap = await loadModel(reviewRepo({ review: { ...base, trailers: ['x'] } }).root, { today: '2026-11-20' });
  assert.equal(notMap.diagnostics.length, 1, notMap.diagnostics.join('\n'));
  assert.match(notMap.diagnostics[0], /^\[S2-MODEL\] \.square2\/review\.json \/trailers /);
  assert.equal(notMap.review, null);
});

test('pre-push hook: a checkout without tools/square2 exits 0 with one notice', () => {
  const hook = join(REPO, 'templates', 'consumer', '.githooks', 'pre-push');
  const dir = join(tempDir('square2-nohook-'), 'repo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  g(dir, ['init', '--quiet', '-b', 'main']);
  g(dir, ['add', '-A']);
  g(dir, ['commit', '--quiet', '-m', 'old tree']);
  const sha = g(dir, ['rev-parse', 'HEAD']);
  const res = spawnSync('sh', [hook, 'origin', 'https://example.invalid/r.git'], { cwd: dir, input: `refs/heads/main ${sha} refs/heads/main ${'0'.repeat(40)}\n`, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stderr, 'square² not present in this checkout; skipping\n');
  assert.equal(res.stdout, '');
});
