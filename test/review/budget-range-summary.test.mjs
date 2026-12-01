import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { FIELD_CAPS, WITHHELD, renderStepSummary } from '../../src/review/render.mjs';
import { cleanup, reviewCli, reviewRepo, reviewSettings, shown } from '../support/review-repo.mjs';

after(cleanup);

/** @returns {{ calls: string[], fetch: typeof fetch }} */
function counting() {
  /** @type {string[]} */
  const calls = [];
  return { calls, fetch: async (input) => { calls.push(String(input)); throw new Error('a test reached the network'); } };
}

test('budget with budget: false in review.json prints one line that the budget is off, exits 0 and makes no network call', async () => {
  const repo = reviewRepo({ review: reviewSettings({ budget: false }) });
  const net = counting();
  const r = await reviewCli(['budget'], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'budget: off (budget: false in .square2/review.json); nothing read\n');
  assert.deepEqual(net.calls, []);
});

test('review prepare: --base or --head without --pr is S2-USAGE before the settings and the network', async () => {
  const repo = reviewRepo({ review: reviewSettings({ reviewers: [] }) });
  for (const [args, name] of /** @type {Array<[string[], string]>} */ ([[['--base', 'main'], '--base'], [['--head', 'main'], '--head'], [['--base', 'a', '--head', 'b'], '--base'], [['--from', 'a', '--to', 'b', '--head', 'c'], '--head']])) {
    const net = counting();
    const r = await reviewCli(['review', 'prepare', ...args], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, new RegExp(`^\\[S2-USAGE\\] ${name} belongs to --pr — `), args.join(' '));
    assert.deepEqual(net.calls, [], args.join(' '));
  }
});

test('the step summary cleans and caps every error text and reason; a text that looks like a secret is withheld', () => {
  const nasty = 'unknown key `<img src=x onerror=alert(1)>` in group **bold** @someone [link](https://e.invalid) \u202edirection\u202c';
  const secret = `token ghp_${'a'.repeat(36)}`;
  const out = renderStepSummary({ status: 'review-error', reason: `reason ${nasty}`, errors: [nasty, secret, 'x'.repeat(FIELD_CAPS.evidence + 500)] });
  assert.doesNotMatch(out, /<img|\*\*bold\*\*|\u202e|\u202c|ghp_/);
  assert.doesNotMatch(out, /@someone/);
  assert.ok(out.includes('&lt;img'), out);
  assert.ok(out.includes(`- error: ${WITHHELD}`));
  assert.ok(out.includes('truncated 500 characters'), 'capped');
  assert.equal(out.split('\n').filter((l) => l.startsWith('- error: ')).length, 3);
});
