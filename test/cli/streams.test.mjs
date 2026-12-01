import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, TODAY, VIOLATION, bin, cli, shown, simpleRepo } from '../support/cli-fixture.mjs';
import { impactRepo } from '../support/impact-fixture.mjs';
import { writeGuardrails } from '../support/judge-fixture.mjs';
import { cleanup, engineGuardrail, externalGuardrail, tempDir } from '../support/model-fixture.mjs';
import { itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { archRepo } from '../support/repo-fixture.mjs';

after(cleanup);

/** @type {import('../../src/base/process.mjs').Run} */
const buggy = async () => { throw new TypeError('a bug in the listing'); };

test('an internal error of replay puts its line on standard error and leaves standard output empty', async () => {
  const repo = archRepo();
  const r = await cli(['replay', '--guardrail', 'ARCH-UNIT', '--commit', 'HEAD'], { cwd: repo.root, run: buggy });
  assert.equal(r.code, 2, shown(r));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^\[S2-TOOL\] internal error: a bug in the listing$/m);
  assert.match(r.stderr, /^TypeError: a bug in the listing\n {4}at /m);
});

test('an internal error of a --json form puts its line on standard error and leaves standard output empty', async () => {
  const repo = impactRepo({ workspaces: ['pnpm'] });
  const r = await cli(['impact', '--files', 'packages/pkg-a/src/index.ts', '--json'], { cwd: repo.root, run: buggy });
  assert.equal(r.code, 2, shown(r));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^\[S2-TOOL\] internal error: a bug in the listing$/m);
  const plain = await cli(['check'], { cwd: archRepo().root, run: buggy });
  assert.equal(plain.stdout, '[S2-TOOL] internal error: a bug in the listing\n', 'without --json the line stays on standard output');
});

test('arguments that cannot be read: the stream of S2-USAGE follows the command, and the other stream is empty', async () => {
  const repo = simpleRepo();
  const toStdout = [['check', '--json'], ['check', '--json=1'], ['selftest', '--frobnicate', '--json'], ['frobnicate', '--json']];
  for (const args of toStdout) {
    const r = await cli(args, { cwd: repo.root });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-USAGE\] /, args.join(' '));
    assert.equal(r.stderr, '', args.join(' '));
  }
  const toStderr = [['explain', 'src/app.ts', '--json=yes'], ['impact', '--base', 'HEAD', '--json=1'], ['explain', '--frobnicate', '--json'], ['get', '--frobnicate'], ['--root', repo.root, 'replay', '--frobnicate'], ['judge']];
  for (const args of toStderr) {
    const r = await cli(args, { cwd: repo.root });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /^\[S2-USAGE\] /, args.join(' '));
  }
});

test('judge writes its report first: a report that cannot be written leaves standard output empty, also when the base gives lines', async () => {
  const repo = simpleRepo();
  repo.git(['checkout', '-q', '-b', 'topic']);
  writeGuardrails(repo, [{ ...engineGuardrail(), state: 'observe' }, externalGuardrail()]);
  repo.commit('demote');
  const lines = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(lines.code, 1, shown(lines));
  assert.match(lines.stdout, /^\[S2-POLICY\] /m);
  const r = await cli(['judge', '--base', 'main', '--report', 'no/dir/r.json'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^\[S2-TOOL\] cannot write no\/dir\/r\.json \(ENOENT\)/m);
});

test('a tampered copy and an unresolved base print their cause first; a report that cannot be written adds its own line', async () => {
  const tampered = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  const t = await cli(['check', '--report', 'no/dir/r.json'], { cwd: tampered.root });
  assert.equal(t.code, 2, shown(t));
  assert.match(t.stdout, /^\[S2-VENDOR\] .*\n\[S2-TOOL\] cannot write no\/dir\/r\.json \(ENOENT\)/);
  const repo = simpleRepo();
  const b = await cli(['check', '--base', 'f'.repeat(40), '--report', 'no/dir/r.json'], { cwd: repo.root });
  assert.equal(b.code, 2, shown(b));
  assert.match(b.stdout, /^\[S2-HISTORY\] .*\n\[S2-TOOL\] cannot write no\/dir\/r\.json \(ENOENT\)/);
});

test('every argument of check is checked before anything is written, also on a tampered copy', async () => {
  const tampered = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  for (const args of [['check', '--format', 'text', '--report', 'r.json'], ['check', '--only', 'A,,B', '--report', 'r.json']]) {
    const r = await cli(args, { cwd: tampered.root });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, /^\[S2-USAGE\] /);
    assert.doesNotMatch(r.stdout, /S2-VENDOR/);
    assert.equal(existsSync(join(tampered.root, 'r.json')), false);
  }
});

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ stdout?: number | 'pipe', closeStderr?: boolean }} opts
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function run(args, cwd, opts) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, SQUARE2_TODAY: TODAY }, stdio: ['ignore', opts.stdout ?? 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    if (opts.closeStderr) child.stderr.destroy();
    else child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a closed standard error stops only that stream: standard output and the exit code stay', async () => {
  const repo = pipelineRepo({ registries: [itemsRegistry()], files: { 'gen/items.mjs': 'for (let i = 0; i < 2000; i++) process.stderr.write(`broken ${i}\\n`);\nprocess.exit(3);\n' } });
  const r = await run(['generate'], repo.root, { closeStderr: true });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /^\[ARCH-REGISTRY\] .*the generator failed/m);
});

const FULL = existsSync('/dev/full');

test('a write error on standard output that is no closed pipe: exit 2 and one line on standard error, no stack', { skip: !FULL && '/dev/full does not exist here' }, async () => {
  const repo = simpleRepo();
  repo.put('src/b.ts', VIOLATION);
  for (const args of [['get', 'branch'], ['check']]) {
    const fd = openSync('/dev/full', 'w');
    try {
      const r = await run(args, repo.root, { stdout: fd });
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /^\[S2-TOOL\] cannot write standard output \(ENOSPC\)$/m, args.join(' '));
      assert.doesNotMatch(r.stderr, /^\s+at /m);
      assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('[S2-TOOL] cannot write')).length, 1);
    } finally {
      closeSync(fd);
    }
  }
});

test('a git that cannot be started is S2-TOOL for every command, not a missing repository', () => {
  const repo = simpleRepo();
  const empty = tempDir('square2-cli-nogit-');
  for (const [args, stream] of /** @type {const} */ ([[['check'], 'stdout'], [['get', 'branch'], 'stderr'], [['explain', 'src/app.ts'], 'stdout'], [['check', '--root', '.'], 'stdout']])) {
    const r = bin([...args], { cwd: repo.root, env: { PATH: empty } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r[stream], /^\[S2-TOOL\] git cannot run, so the repository cannot be found — Instead: /, args.join(' '));
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /S2-MODEL/);
  }
});

test('--help after an unknown, empty or gone command or an invalid subcommand is the S2-USAGE line of the same arguments without it', async () => {
  const dir = tempDir('square2-cli-badhelp-');
  for (const args of [['frobnicate'], [''], ['check-policy'], ['config', 'get', 'branch'], ['baseline', 'drop'], ['baseline'], ['exceptions', 'nope']]) {
    const plain = await cli(args, { cwd: dir });
    for (const help of ['--help', '-h']) {
      const r = await cli([...args, help], { cwd: dir });
      assert.equal(r.code, 2, `${JSON.stringify(args)} ${help}: ${shown(r)}`);
      assert.equal(r.stdout, plain.stdout, JSON.stringify(args));
      assert.doesNotMatch(r.stdout, /^Usage:/m);
    }
  }
  const ok = await cli(['baseline', 'show', '--help'], { cwd: dir });
  assert.equal(ok.code, 0, 'a command of the table with --help prints the usage text');
});

test('impact --files and impact --base print the lines of a model that does not load in the same way, each once', async () => {
  const repo = impactRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, '.square2', 'guardrails.json'), '{');
  const viaBase = await cli(['impact', '--base', base], { cwd: repo.root });
  const viaFiles = await cli(['impact', '--files', 'packages/pkg-a/src/index.ts'], { cwd: repo.root });
  assert.equal(viaFiles.code, 2, shown(viaFiles));
  assert.equal(viaFiles.stdout, viaBase.stdout);
  for (const l of viaFiles.stdout.trim().split('\n')) {
    assert.equal((l.match(/\[S2-MODEL\]/g) ?? []).length, 1, l);
    assert.equal((l.match(/ — Instead: /g) ?? []).length, 1, l);
  }
  assert.ok(readFileSync(join(repo.root, '.square2', 'guardrails.json'), 'utf8') === '{');
});
