import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeRunArtifacts } from '../support/review-artifacts.mjs';
import { cleanup, reviewCli, reviewRepo, reviewSettings, shown, tempDir } from '../support/review-repo.mjs';

after(cleanup);

/**
 * A transport that counts its calls and answers none.
 * @returns {{ calls: string[], fetch: typeof fetch }}
 */
function counting() {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    fetch: async (input) => {
      calls.push(String(input instanceof Request ? input.url : input));
      throw new Error('a test reached the network');
    },
  };
}

/**
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {string[]} every entry below the directory
 */
function entries(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => [`${prefix}${e.name}`, ...(e.isDirectory() ? entries(join(dir, e.name), `${prefix}${e.name}/`) : [])]).sort();
}

test('review prepare checks the combination of its range options before any network call', async () => {
  const repo = reviewRepo();
  const cases = [
    [['--pr', '5'], /^\[S2-USAGE\] --pr needs a number plus --base <sha> and --head <sha> — /],
    [['--pr', 'x', '--base', 'a', '--head', 'b'], /^\[S2-USAGE\] --pr needs a number/],
    [['--from', 'a'], /^\[S2-USAGE\] --from needs --to — /],
    [['--pr', '1', '--base', 'a', '--head', 'b', '--from', 'c', '--to', 'd'], /^\[S2-USAGE\] --pr cannot be combined with --from\/--to — /],
  ];
  for (const [args, line] of /** @type {Array<[string[], RegExp]>} */ (cases)) {
    const net = counting();
    const r = await reviewCli(['review', 'prepare', ...args, '--out', join(tempDir('square2-order-'), 'ctx')], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, line, args.join(' '));
    assert.deepEqual(net.calls, [], `${args.join(' ')}: no network call`);
  }
});

test('review prepare refuses settings without a reviewer before any network call', async () => {
  for (const review of [reviewSettings({ reviewers: [] }), null]) {
    const repo = reviewRepo({ review });
    const net = counting();
    const r = await reviewCli(['review', 'prepare', '--out', join(tempDir('square2-order-'), 'ctx')], { cwd: repo.root, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, /^\[S2-REVIEW-PREPARE\] review config: no reviewer configured \(reviewers in \.square2\/review\.json\) — /);
    assert.deepEqual(net.calls, [], 'no network call');
  }
});

test('the default places of review prepare, run and validate inside .square2 are S2-USAGE before anything is written or fetched', async () => {
  const repo = reviewRepo();
  const inside = join(repo.root, '.square2');
  const before = entries(inside);
  const cases = [
    [['review', 'prepare'], /^\[S2-USAGE\] the default of --out "square2-review" names a place inside \.square2 or the vendored copy of the tool — /],
    [['review', 'run'], /^\[S2-USAGE\] the default of --out "square2-analysis" names a place inside \.square2 or the vendored copy of the tool — /],
    [['review', 'validate'], /^\[S2-USAGE\] the default of --context "square2-review" names a place inside \.square2 or the vendored copy of the tool — /],
  ];
  for (const [args, line] of /** @type {Array<[string[], RegExp]>} */ (cases)) {
    const net = counting();
    const r = await reviewCli(['--root', repo.root, ...args], { cwd: inside, env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetch: net.fetch });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, line, args.join(' '));
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.deepEqual(net.calls, [], `${args.join(' ')}: no network call`);
    assert.deepEqual(entries(inside), before, `${args.join(' ')}: nothing written`);
  }
});

test('review run --context and review validate --context inside .square2 are S2-USAGE: the settings file is never replaced', async () => {
  const repo = reviewRepo();
  const settings = readFileSync(join(repo.root, '.square2', 'review.json'), 'utf8');
  const art = writeRunArtifacts(tempDir('square2-places-'), { from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40), branch: 'main' });
  const outside = join(tempDir('square2-places-out-'), 'analysis');
  mkdirSync(outside);
  const cases = [
    [['review', 'validate', '--context', '.square2', '--analysis', art.analysis], /^\[S2-USAGE\] --context "\.square2" names a place inside \.square2 or the vendored copy of the tool — /],
    [['review', 'validate', '--context', '.square2/context.json', '--analysis', art.analysis], /^\[S2-USAGE\] --context "\.square2\/context\.json" names a place inside/],
    [['review', 'run', '--context', '.square2', '--out', outside], /^\[S2-USAGE\] --context "\.square2" names a place inside \.square2 or the vendored copy of the tool — /],
  ];
  for (const [args, line] of /** @type {Array<[string[], RegExp]>} */ (cases)) {
    const r = await reviewCli(args, { cwd: repo.root, env: {} });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, line, args.join(' '));
    assert.equal(readFileSync(join(repo.root, '.square2', 'review.json'), 'utf8'), settings);
    assert.deepEqual(readdirSync(join(repo.root, '.square2')).sort(), ['guardrails.json', 'policy.json', 'review.json']);
  }
});
