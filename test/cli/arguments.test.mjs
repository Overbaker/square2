import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArguments } from '../../src/cli/main.mjs';
import { bin, cli, shown, snapshot } from '../support/cli-fixture.mjs';
import { cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * For every command: a valid call (its required options and arguments), and the place where an
 * extra argument goes. The calls are never run with these values alone.
 * @type {Array<{ args: string[], extra: string[] }>}
 */
const COMMANDS = [
  { args: ['check'], extra: ['stray'] },
  { args: ['selftest'], extra: ['stray'] },
  { args: ['generate'], extra: ['stray'] },
  { args: ['explain', 'src/app.ts'], extra: ['src/other.ts'] },
  { args: ['impact', '--base', 'HEAD'], extra: ['stray'] },
  { args: ['journeys', '--out', 'out'], extra: ['stray'] },
  { args: ['ledger'], extra: ['stray'] },
  { args: ['baseline', 'show'], extra: ['stray'] },
  { args: ['baseline', 'shrink'], extra: ['stray'] },
  { args: ['baseline', 'grow', '--approval', 'A-1'], extra: ['stray'] },
  { args: ['exceptions', 'lint'], extra: ['stray'] },
  { args: ['archive', '--sha', 'a'.repeat(40), '--to', 'out', 'r.json'], extra: [] },
  { args: ['vendor', '--from', 'src', '--ref', 'v1'], extra: ['stray'] },
];

/** The options of each command that take a value. */
const VALUED = {
  check: ['--only', '--base', '--report', '--format'],
  judge: ['--base', '--head', '--report'],
  selftest: ['--only'],
  explain: ['--guardrail'],
  impact: ['--base', '--run', '--files'],
  journeys: ['--out', '--catalog'],
  replay: ['--guardrail', '--candidate', '--fixtures', '--commit', '--since', '--out'],
  'baseline grow': ['--approval'],
  archive: ['--sha', '--to'],
  vendor: ['--from', '--ref'],
};

/**
 * @param {string[]} args
 * @returns {string} the command with its second word
 */
function nameOf(args) {
  return args[0] === 'baseline' || args[0] === 'exceptions' ? `${args[0]} ${args[1]}` : /** @type {string} */ (args[0]);
}

/**
 * @param {{ root: string }} repo
 * @param {string[]} args
 * @param {RegExp} line
 */
async function refused(repo, args, line) {
  const before = snapshot(repo.root);
  const r = await cli(args, { cwd: repo.root });
  assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
  assert.match(r.stdout, line, `${args.join(' ')}: ${shown(r)}`);
  assert.equal(r.stdout.trim().split('\n').length, 1, `${args.join(' ')}: one line`);
  assert.deepEqual(snapshot(repo.root), before, `${args.join(' ')} wrote nothing`);
}

/**
 * Like refused, for a command whose standard output is data: the line goes to standard error and
 * standard output stays empty.
 * @param {{ root: string }} repo
 * @param {string[]} args
 * @param {RegExp} line
 */
async function refusedData(repo, args, line) {
  const before = snapshot(repo.root);
  const r = await cli(args, { cwd: repo.root });
  assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
  assert.equal(r.stdout, '', `${args.join(' ')}: ${shown(r)}`);
  assert.match(r.stderr, line, `${args.join(' ')}: ${shown(r)}`);
  assert.equal(r.stderr.trim().split('\n').length, 1, `${args.join(' ')}: one line`);
  assert.deepEqual(snapshot(repo.root), before, `${args.join(' ')} wrote nothing`);
}

test('Strict arguments of the commands whose standard output is data: get, replay and judge put S2-USAGE on standard error', async () => {
  const repo = createRepo();
  const data = [
    { args: ['judge', '--base', 'HEAD'], extra: ['stray'], options: ['--base', '--head', '--report'], name: 'judge' },
    { args: ['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', 'HEAD'], extra: ['stray'], options: ['--guardrail', '--candidate', '--fixtures', '--commit', '--since', '--out'], name: 'replay' },
    { args: ['get', 'branch'], extra: ['other'], options: [], name: 'get' },
  ];
  for (const { args, extra, options, name } of data) {
    await refusedData(repo, [...args, '--frobnicate'], /^\[S2-USAGE\] unknown option --frobnicate for /);
    await refusedData(repo, [...args, ...extra], new RegExp(`^\\[S2-USAGE\\] ${name} takes (no argument|at most \\d argument\\(s\\)), not "${extra[0]}"`));
    await refusedData(repo, [...args, '--', 'x'], /^\[S2-USAGE\] .* takes no argument after -- — Instead: /);
    for (const option of options) {
      await refusedData(repo, [...args, option], new RegExp(`^\\[S2-USAGE\\] ${option} needs a value`));
      await refusedData(repo, [...args, option, '--report', 'r.json'], new RegExp(`^\\[S2-USAGE\\] ${option} needs a value`));
    }
  }
  for (const args of [['judge', '--base'], ['judge', '--base', '--head', 'HEAD']]) await refusedData(repo, args, /^\[S2-USAGE\] --base needs a value/);
  await refusedData(repo, ['--root', repo.root, 'get', '--frobnicate'], /^\[S2-USAGE\] unknown option --frobnicate for get/);
});

test('Strict arguments: an unknown option is S2-USAGE for every command, and nothing is written', async () => {
  const repo = createRepo();
  for (const { args } of COMMANDS) {
    await refused(repo, [...args, '--frobnicate'], /^\[S2-USAGE\] unknown option --frobnicate for /);
    await refused(repo, [...args, '--frobnicate=1'], /^\[S2-USAGE\] unknown option --frobnicate for /);
    await refused(repo, [...args, '-x'], /^\[S2-USAGE\] unknown option -x for /);
  }
});

test('Strict arguments: an argument too many is S2-USAGE for every command that has a limit', async () => {
  const repo = createRepo();
  for (const { args, extra } of COMMANDS) {
    if (extra.length === 0) continue;
    await refused(repo, [...args, ...extra], new RegExp(`^\\[S2-USAGE\\] ${nameOf(args)} takes (no argument|at most \\d argument\\(s\\)), not "${extra[0]}"`));
  }
});

test('Strict arguments: an option without its value is S2-USAGE, at the end, before another option and as --x=', async () => {
  const repo = createRepo();
  for (const { args } of COMMANDS) {
    for (const option of VALUED[/** @type {keyof typeof VALUED} */ (nameOf(args))] ?? []) {
      await refused(repo, [...args, option], new RegExp(`^\\[S2-USAGE\\] ${option} needs a value`));
      await refused(repo, [...args, option, '--report', 'r.json'], new RegExp(`^\\[S2-USAGE\\] ${option} needs a value`));
      await refused(repo, [...args, `${option}=`], new RegExp(`^\\[S2-USAGE\\] ${option} needs a value`));
    }
  }
  await refused(repo, ['check', '--root'], /^\[S2-USAGE\] --root needs a value/);
});

test('Arguments after a double dash: -- is S2-USAGE for every command, and check -- --report writes no report', async () => {
  const repo = createRepo();
  for (const { args } of COMMANDS) await refused(repo, [...args, '--', 'x'], /^\[S2-USAGE\] .* takes no argument after -- — Instead: /);
  const r = bin(['check', '--', '--report', 'r.json'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] check takes no argument after --/);
  assert.equal(existsSync(join(repo.root, 'r.json')), false);
  const before = bin(['check', '--report', 'r.json', '--'], { cwd: repo.root });
  assert.equal(before.code, 2, shown(before));
  assert.equal(existsSync(join(repo.root, 'r.json')), false, 'a report named before -- is not written either');
});

test('a base option without a value is S2-USAGE and nothing is written', async () => {
  const repo = createRepo();
  for (const args of [['check', '--base'], ['check', '--base', '--report', 'r.json'], ['check', '--report', 'r.json', '--base'], ['impact', '--base']]) {
    await refused(repo, args, /^\[S2-USAGE\] --base needs a value/);
  }
  assert.equal(existsSync(join(repo.root, 'r.json')), false);
});

test('an option given twice, a value for a flag, a missing required option and an unknown command are S2-USAGE', async () => {
  const repo = createRepo();
  await refused(repo, ['check', '--base', 'HEAD', '--base', 'HEAD'], /^\[S2-USAGE\] --base is given twice/);
  await refused(repo, ['check', '--cache-report=yes'], /^\[S2-USAGE\] --cache-report takes no value/);
  await refused(repo, ['ledger', '--check', '--check'], /^\[S2-USAGE\] --check is given twice/);
  await refusedData(repo, ['judge'], /^\[S2-USAGE\] judge needs --base <value>/);
  await refusedData(repo, ['judge', '--head', 'HEAD'], /^\[S2-USAGE\] judge needs --base <value>/);
  await refused(repo, ['journeys'], /^\[S2-USAGE\] journeys needs --out <value>/);
  await refused(repo, ['baseline', 'grow'], /^\[S2-USAGE\] baseline grow needs --approval <value>/);
  await refused(repo, ['archive', '--sha', 'a'.repeat(40), '--to', 'out'], /^\[S2-USAGE\] archive needs an argument/);
  await refusedData(repo, ['get'], /^\[S2-USAGE\] get needs an argument/);
  await refused(repo, ['vendor', '--ref', 'v1'], /^\[S2-USAGE\] vendor needs --from <value>/);
  await refused(repo, ['baseline'], /^\[S2-USAGE\] baseline needs one of show, shrink, grow/);
  await refused(repo, ['baseline', 'drop'], /^\[S2-USAGE\] baseline needs one of show, shrink, grow, not "drop"/);
  await refused(repo, ['exceptions', 'check'], /^\[S2-USAGE\] exceptions needs one of lint, not "check"/);
  await refused(repo, ['frobnicate'], /^\[S2-USAGE\] unknown command "frobnicate"/);
  await refused(repo, ['--only', 'x', 'check'], /^\[S2-USAGE\] unknown option --only before the command/);
  await refused(repo, ['check', '--format', 'text'], /^\[S2-USAGE\] --format "text" is not known/);
  await refused(repo, ['check', '--only', 'S2-A,,S2-B'], /^\[S2-USAGE\] --only "S2-A,,S2-B" holds an empty id glob/);
  await refused(repo, ['explain'], /^\[S2-USAGE\] explain needs a path or --guardrail <id>, not both/);
  await refused(repo, ['explain', 'src/app.ts', '--guardrail', 'S2-NO-VENDOR'], /^\[S2-USAGE\] explain needs a path or --guardrail <id>, not both/);
  await refusedData(repo, ['replay', '--commit', 'HEAD'], /^\[S2-USAGE\] replay needs exactly one of --guardrail <id> and --candidate <file>/);
  await refusedData(repo, ['replay', '--guardrail', 'S2-NO-VENDOR', '--since', 'two'], /^\[S2-USAGE\] --since "two" is no whole number of days/);
  await refused(repo, ['archive', '--sha', 'abc', '--to', 'out', 'r.json'], /^\[S2-USAGE\] --sha "abc" is no full commit id/);
});

test('the old argument cases of the policy command: policy and sync are unknown, judge takes no stray argument and no --check', async () => {
  const repo = createRepo();
  await refused(repo, ['policy', '--base', 'HEAD', 'stray'], /^\[S2-USAGE\] unknown command "policy"/);
  await refused(repo, ['sync', '--base', 'HEAD'], /^\[S2-USAGE\] unknown command "sync"/);
  await refusedData(repo, ['judge', '--base', 'HEAD', 'stray'], /^\[S2-USAGE\] judge takes no argument, not "stray"/);
  await refusedData(repo, ['judge', '--base', 'HEAD', '--check'], /^\[S2-USAGE\] unknown option --check for judge/);
  await refusedData(repo, ['judge', '--base', 'HEAD', '--', '--head', 'HEAD'], /^\[S2-USAGE\] judge takes no argument after --/);
});

test('parseArguments: values after = or as the next argument, --files with several paths, --root anywhere', () => {
  const p = /** @type {Exclude<ReturnType<typeof parseArguments>, 'help'>} */ (parseArguments(['--root', 'r', 'impact', '--base=main', '--files', 'a.ts', 'b.ts', '--files=c.ts', '--explain']));
  assert.equal(p.command, 'impact');
  assert.equal(p.root, 'r');
  assert.equal(p.values.get('--base'), 'main');
  assert.deepEqual(p.lists.get('--files'), ['a.ts', 'b.ts', 'c.ts']);
  assert.deepEqual([...p.flags], ['--explain']);
  const q = /** @type {Exclude<ReturnType<typeof parseArguments>, 'help'>} */ (parseArguments(['baseline', 'grow', '--approval', 'A-1', '--root=x']));
  assert.equal(q.command, 'baseline grow');
  assert.equal(q.root, 'x');
  assert.equal(parseArguments(['check', '--help', '--frobnicate']), 'help');
});

test('parseArguments reads the rows of review, publish-gate and budget strictly', () => {
  const p = /** @type {Exclude<ReturnType<typeof parseArguments>, 'help'>} */ (parseArguments(['review', 'publish', '--context=ctx', '--analysis', 'ana', '--test', '--nonce', 'n1', '--allow-same-family', '--root', 'r']));
  assert.equal(p.command, 'review publish');
  assert.equal(p.root, 'r');
  assert.deepEqual([...p.values], [['--context', 'ctx'], ['--analysis', 'ana'], ['--nonce', 'n1']]);
  assert.deepEqual([...p.flags].sort(), ['--allow-same-family', '--test']);
  const g = /** @type {Exclude<ReturnType<typeof parseArguments>, 'help'>} */ (parseArguments(['publish-gate', '--report', 'r.json', '--branch', 'main', '--test']));
  assert.equal(g.command, 'publish-gate');
  assert.deepEqual([...g.values], [['--report', 'r.json'], ['--branch', 'main']]);
  assert.equal(/** @type {any} */ (parseArguments(['budget', '--repo', 'o/n'])).values.get('--repo'), 'o/n');
  assert.equal(/** @type {any} */ (parseArguments(['review', 'guard-env'])).command, 'review guard-env');
  for (const [args, message] of /** @type {Array<[string[], RegExp]>} */ ([
    [['review', 'prepare', '--model', 'm'], /unknown option --model for review prepare/],
    [['review', 'run', '--branch', 'main'], /unknown option --branch for review run/],
    [['review', 'validate', '--test'], /unknown option --test for review validate/],
    [['review', 'guard-env', 'x'], /review guard-env takes no argument, not "x"/],
    [['publish-gate', '--report'], /--report needs a value/],
    [['publish-gate', '--report', '-r'], /--report needs a value/],
    [['budget', '--repo='], /--repo needs a value/],
    [['budget', '--', '--repo', 'o/n'], /budget takes no argument after --/],
    [['review'], /review needs one of prepare, run, validate, publish, guard-env/],
    [['review', 'drop'], /review needs one of prepare, run, validate, publish, guard-env, not "drop"/],
  ])) {
    assert.throws(() => parseArguments(args), (e) => /** @type {any} */ (e).code === 'S2-USAGE' && message.test(String(/** @type {any} */ (e).message)), args.join(' '));
  }
  assert.equal(parseArguments(['review', '--help']), 'help');
  assert.equal(parseArguments(['review', 'run', '--help']), 'help');
});
