import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { bin, snapshot, toolSource } from '../support/cli-fixture.mjs';
import { cleanup, reviewCli, reviewPolicy, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';
import { GH } from '../support/review-e-repo.mjs';

after(cleanup);

const TOOL = 'tools/square2';
const TAMPERED = /^\[S2-VENDOR\] tools\/square2 tree_sha256 [0-9a-f]{64} does not match \.square2\/lock\.json [0-9a-f]{64} — Instead: /;

/**
 * Every subcommand of the review, publish-gate and budget, with one of its options that takes a
 * value (null: it has none).
 * @type {Array<{ args: string[], valued: string | null }>}
 */
const COMMANDS = [
  { args: ['review', 'prepare'], valued: '--out' },
  { args: ['review', 'run'], valued: '--out' },
  { args: ['review', 'validate'], valued: '--out' },
  { args: ['review', 'publish'], valued: '--context' },
  { args: ['review', 'guard-env'], valued: null },
  { args: ['publish-gate'], valued: '--report' },
  { args: ['budget'], valued: '--repo' },
];

/** @returns {{ fetch: typeof fetch, calls: string[] }} */
function countingNetwork() {
  /** @type {string[]} */
  const calls = [];
  return { calls, fetch: async (input) => { calls.push(String(input)); throw new Error('a test reached the network'); } };
}

/**
 * @param {string} root
 * @param {string[]} args
 * @param {RegExp} line
 */
async function refused(root, args, line) {
  const before = snapshot(root);
  const net = countingNetwork();
  const r = await reviewCli(args, { cwd: root, env: GH, fetch: net.fetch });
  assert.equal(r.code, 2, `${JSON.stringify(args)}: ${shown(r)}`);
  assert.match(r.stdout, line, `${JSON.stringify(args)}: ${shown(r)}`);
  assert.equal(r.stdout.trim().split('\n').length, 1, `${JSON.stringify(args)}: one line`);
  assert.equal(r.stderr, '', JSON.stringify(args));
  assert.deepEqual(net.calls, [], `${JSON.stringify(args)}: no network call`);
  assert.deepEqual(snapshot(root), before, `${JSON.stringify(args)} wrote nothing`);
}

test('the review, publish-gate and budget read their arguments strictly: S2-USAGE, exit 2, nothing written, no network call', async () => {
  const repo = reviewRepo();
  for (const { args, valued } of COMMANDS) {
    const name = args.join(' ');
    await refused(repo.root, [...args, '--frobnicate'], new RegExp(`^\\[S2-USAGE\\] unknown option --frobnicate for ${name} — `));
    await refused(repo.root, [...args, 'stray'], new RegExp(`^\\[S2-USAGE\\] ${name} takes no argument, not "stray" — `));
    await refused(repo.root, [...args, '--', 'x'], new RegExp(`^\\[S2-USAGE\\] ${name} takes no argument after -- — `));
    await refused(repo.root, [...args, '--'], new RegExp(`^\\[S2-USAGE\\] ${name} takes no argument after -- — `));
    if (valued === null) continue;
    await refused(repo.root, [...args, valued], new RegExp(`^\\[S2-USAGE\\] ${valued} needs a value — `));
    await refused(repo.root, [...args, valued, ''], new RegExp(`^\\[S2-USAGE\\] ${valued} needs a value — `));
    await refused(repo.root, [...args, `${valued}=`], new RegExp(`^\\[S2-USAGE\\] ${valued} needs a value — `));
    await refused(repo.root, [...args, valued, '-x'], new RegExp(`^\\[S2-USAGE\\] ${valued} needs a value — `));
    await refused(repo.root, [...args, valued, 'a', valued, 'b'], new RegExp(`^\\[S2-USAGE\\] ${valued} is given twice — `));
  }
  await refused(repo.root, ['review'], /^\[S2-USAGE\] review needs one of prepare, run, validate, publish, guard-env — /);
  await refused(repo.root, ['review', 'frobnicate'], /^\[S2-USAGE\] review needs one of prepare, run, validate, publish, guard-env, not "frobnicate" — /);
  await refused(repo.root, ['review', 'prepare', '--allow-same-family'], /^\[S2-USAGE\] unknown option --allow-same-family for review prepare — /);
  await refused(repo.root, ['review', 'publish', '--test=yes'], /^\[S2-USAGE\] --test takes no value — /);
  await refused(repo.root, ['publish-gate', '--square2-dir', '.square2'], /^\[S2-USAGE\] unknown option --square2-dir for publish-gate — /);
});

test('an --out of review prepare, run or validate inside .square2 or the vendored copy is S2-USAGE and writes nothing', async () => {
  const repo = reviewRepo({ policy: reviewPolicy({ vendored_path: TOOL }) });
  for (const args of [['review', 'prepare'], ['review', 'run'], ['review', 'validate']]) {
    for (const place of ['.square2/ctx', '.square2', `${TOOL}/out`, join(repo.root, '.square2', 'x.json')]) {
      await refused(repo.root, [...args, '--out', place], /^\[S2-USAGE\] --out "[^"]+" names a place inside \.square2 or the vendored copy of the tool — Instead: write it outside \.square2 and the vendored copy$/m);
    }
  }
  assert.equal(existsSync(join(repo.root, TOOL)), false);
});

test('Edited vendored file: every subcommand that works on a repository exits 2 with S2-VENDOR before anything else; run and guard-env do not look', async () => {
  const { src } = toolSource();
  const repo = reviewRepo({ policy: reviewPolicy({ vendored_path: TOOL }) });
  const v = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(v.code, 0, shown(v));
  appendFileSync(join(repo.root, TOOL, 'src', 'base', 'clock.mjs'), '\n');
  const out = join(tempDir('square2-review-tamper-'), 'ctx');
  for (const args of [
    ['review', 'prepare', '--branch', 'main', '--out', out],
    ['review', 'validate', '--context', out],
    ['review', 'publish', '--context', out],
    ['publish-gate', '--report', 'report.json', '--branch', 'main'],
    ['budget'],
  ]) {
    const net = countingNetwork();
    const r = await reviewCli(args, { cwd: repo.root, env: GH, fetch: net.fetch, review: { prepare: async () => { throw new Error('prepare ran'); } } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, TAMPERED, args.join(' '));
    assert.equal(r.stdout.trim().split('\n').length, 1, args.join(' '));
    assert.deepEqual(net.calls, [], args.join(' '));
    assert.equal(existsSync(out), false, args.join(' '));
  }
  const guard = await reviewCli(['review', 'guard-env'], { cwd: repo.root, env: {} });
  assert.equal(guard.code, 0, shown(guard));
  assert.equal(guard.stdout, 'guard-env: no GitHub credentials in the environment\n');
  const viaBin = bin(['review', 'prepare', '--branch', 'main', '--out', out], { cwd: repo.root, bin: join(repo.root, TOOL, 'bin', 'square2.mjs'), env: { GITHUB_TOKEN: '' } });
  assert.equal(viaBin.code, 2, shown(viaBin));
  assert.match(viaBin.stdout, TAMPERED);
});
