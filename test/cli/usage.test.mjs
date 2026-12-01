import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { USAGE } from '../../src/cli/main.mjs';
import { VERSION } from '../../src/base/version.mjs';
import { bin, cli, shown, snapshot } from '../support/cli-fixture.mjs';
import { cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const COMMANDS = ['check', 'judge', 'selftest', 'generate', 'explain', 'impact', 'journeys', 'ledger', 'replay', 'baseline show', 'baseline shrink', 'baseline grow', 'exceptions lint', 'archive', 'get', 'vendor', 'review prepare', 'review run', 'review validate', 'review publish', 'review guard-env', 'budget', 'publish-gate'];

test('the usage text names the version and every command of the table at the start of a line', () => {
  assert.ok(USAGE.startsWith(`square² (方方) ${VERSION}\n`));
  for (const c of COMMANDS) assert.match(USAGE, new RegExp(`^  ${c}\\b`, 'm'), c);
});

test('the usage text names the options of every command', () => {
  const options = {
    check: ['--only', '--base', '--report', '--format', '--cache-report'],
    judge: ['--base', '--head', '--report'],
    impact: ['--base', '--files', '--explain', '--json', '--run'],
    journeys: ['--out', '--catalog'],
    ledger: ['--check', '--print-recall'],
    replay: ['--guardrail', '--candidate', '--fixtures', '--commit', '--since', '--out'],
    'baseline grow': ['--approval'],
    archive: ['--sha', '--to'],
    vendor: ['--from', '--ref'],
    explain: ['--guardrail', '--json'],
  };
  for (const [command, names] of Object.entries(options)) {
    const block = USAGE.split('\n').filter((l) => l.startsWith(`  ${command} `)).join(' ');
    for (const n of names) assert.ok(block.includes(`${n} `) || block.includes(`${n}]`), `${command} ${n}`);
  }
  assert.match(USAGE, /^ {2}--root <dir>/m);
  assert.match(USAGE, /^ {2}--help/m);
});

test('the usage text lists what is gone with what to use instead', () => {
  const gone = USAGE.slice(USAGE.indexOf('Gone in 0.2'));
  for (const old of ['check --rev <sha>', 'check-policy', 'config get <key>']) assert.ok(gone.includes(old), old);
  assert.match(gone, /use judge --base <rev>/);
  assert.match(gone, /use get <key>/);
});

test('--help and -h alone, and the help options of a command, print the usage text and exit 0, also outside a repository', async () => {
  const dir = tempDir('square2-cli-help-');
  for (const args of [['--help'], ['-h'], ['check', '--help'], ['judge', '-h'], ['review', '--help'], ['publish-gate', '--help']]) {
    const r = await cli(args, { cwd: dir });
    assert.equal(r.code, 0, `${args.join(' ')}: ${shown(r)}`);
    assert.equal(r.stdout, USAGE, args.join(' '));
    assert.equal(r.stderr, '');
  }
  const viaBin = bin(['--help'], { cwd: dir });
  assert.equal(viaBin.code, 0, shown(viaBin));
  assert.equal(viaBin.stdout, USAGE);
});

test('Old option: check --rev HEAD exits 2 with S2-USAGE and nothing is checked or written', async () => {
  const repo = createRepo();
  const before = snapshot(repo.root);
  const r = bin(['check', '--rev', 'HEAD', '--report', 'r.json'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] --rev is gone in 0\.2: check the work tree of that commit instead — Instead: /);
  assert.doesNotMatch(r.stderr, /square2: (ok|failed)/);
  assert.deepEqual(snapshot(repo.root), before);
});

test('the commands and options of 0.1 are S2-USAGE: check-policy, config get, --rev=, and --square2-dir as an unknown option', async () => {
  const repo = createRepo();
  const cases = [
    [['check-policy', '--base', 'HEAD'], /^\[S2-USAGE\] check-policy is gone in 0\.2: run square2 judge --base <rev> — /],
    [['config', 'get', 'branch'], /^\[S2-USAGE\] config is gone in 0\.2: run square2 get <key> — /],
    [['check', '--square2-dir', '.square2'], /^\[S2-USAGE\] unknown option --square2-dir for check — /],
    [['check', '--rev=HEAD'], /^\[S2-USAGE\] --rev is gone in 0\.2/],
    [['--square2-dir', 'x', 'check'], /^\[S2-USAGE\] unknown option --square2-dir before the command — /],
  ];
  for (const [args, line] of /** @type {Array<[string[], RegExp]>} */ (cases)) {
    const r = await cli(args, { cwd: repo.root });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, line, args.join(' '));
  }
  const env = await cli(['get', 'branch'], { cwd: repo.root, env: { SQUARE2_DIR: '/nowhere' } });
  assert.equal(env.code, 0, 'SQUARE2_DIR is not read');
  assert.equal(env.stdout, 'main\n');
});

test('the usage text names the options of every subcommand of review, of publish-gate and of budget', () => {
  const options = {
    'review prepare': ['--branch', '--out', '--pr', '--base', '--head', '--from', '--to', '--repo'],
    'review run': ['--context', '--out', '--model', '--fallback-model', '--allow-same-family'],
    'review validate': ['--context', '--analysis', '--out', '--allow-same-family'],
    'review publish': ['--context', '--analysis', '--allow-same-family', '--branch', '--test', '--nonce', '--repo'],
    'publish-gate': ['--report', '--branch', '--test', '--nonce', '--repo'],
    budget: ['--repo'],
  };
  for (const [command, names] of Object.entries(options)) {
    const block = USAGE.split('\n').filter((l) => l.startsWith(`  ${command} `)).join(' ');
    for (const n of names) assert.ok(block.includes(`${n} `) || block.includes(`${n}]`), `${command} ${n}`);
  }
  assert.match(USAGE, /^ {2}review guard-env\b/m);
});
