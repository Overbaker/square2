import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cli, shown, simpleRepo, snapshot } from '../support/cli-fixture.mjs';
import { impactRepo } from '../support/impact-fixture.mjs';
import { historyRepo } from '../support/learn-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

test('every --only glob is checked before anything is written: a backslash, too many wildcards, also on a tampered copy', async () => {
  const repo = simpleRepo();
  const tampered = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  for (const [root, only] of [[repo.root, 'A\\B'], [repo.root, '*a*a*a*a'], [tampered.root, '*a*a*a*a'], [tampered.root, 'A\\B']]) {
    const r = await cli(['check', '--only', only, '--report', 'r.json'], { cwd: root });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, /^\[S2-USAGE\] --only: the id glob /, only);
    assert.equal(existsSync(join(root, 'r.json')), false, `${only}: no report`);
  }
});

test('a usage problem that the pipeline finds (--only that matches no guardrail) writes no report', async () => {
  const repo = simpleRepo();
  const r = await cli(['check', '--only', 'S2-NOPE-*', '--report', 'r.json'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] /m);
  assert.equal(existsSync(join(repo.root, 'r.json')), false);
});

test('--root that names a missing path or a file is S2-USAGE for every command, with the path as the user gave it', async () => {
  const repo = simpleRepo();
  const absent = join(tempDir('square2-cli-root-'), 'gone');
  for (const [given, shownAs] of [['missing', 'missing'], ['src/app.ts', 'src/app.ts'], [absent, 'gone']]) {
    for (const [args, stream] of /** @type {const} */ ([[['check'], 'stdout'], [['explain', 'src/app.ts'], 'stdout'], [['get', 'branch'], 'stderr'], [['judge', '--base', 'HEAD'], 'stderr']])) {
      const r = await cli(['--root', given, ...args], { cwd: repo.root });
      assert.equal(r.code, 2, `${given} ${args.join(' ')}: ${shown(r)}`);
      assert.match(r[stream], new RegExp(`^\\[S2-USAGE\\] the path of --root "${shownAs.replace(/[./]/g, '\\$&')}" is no directory — `), `${given} ${args.join(' ')}`);
      assert.ok(!`${r.stdout}${r.stderr}`.includes(absent));
    }
  }
});

test('impact --files outside a git work tree selects the journeys as before', async () => {
  const repo = impactRepo();
  const plain = join(tempDir('square2-cli-nogit-'), 'tree');
  cpSync(repo.root, plain, { recursive: true, filter: (src) => !src.split('/').includes('.git') });
  const r = await cli(['impact', '--files', 'pylibs/lib-b/pyproject.toml'], { cwd: plain });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'second\n');
});

test('--report of check and judge never names a file of .square2 or of the vendored copy, also through a link or ..; nothing is written', async () => {
  const repo = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  mkdirSync(join(repo.root, 'tools', 'square2'), { recursive: true });
  symlinkSync(join(repo.root, '.square2'), join(repo.root, 'model-link'));
  const before = snapshot(repo.root);
  const paths = ['.square2/lock.json', '.square2/policy.json', 'src/../.square2/new.json', 'model-link/policy.json', 'tools/square2/r.json', join(repo.root, '.square2', 'x.json')];
  for (const path of paths) {
    for (const [args, stream] of /** @type {const} */ ([[['check'], 'stdout'], [['judge', '--base', 'HEAD'], 'stderr']])) {
      const r = await cli([...args, '--report', path], { cwd: repo.root });
      assert.equal(r.code, 2, `${args[0]} ${path}: ${shown(r)}`);
      assert.match(r[stream], /^\[S2-USAGE\] --report ".*" names a place inside \.square2 or the vendored copy of the tool — /, `${args[0]} ${path}`);
      assert.ok(!r[stream].includes(repo.root));
    }
  }
  assert.deepEqual(snapshot(repo.root), before);
});

test('--out of replay may name a file below .square2/replay/ and no other place of .square2', async () => {
  const { repo, c1 } = historyRepo();
  const refused = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1, '--out', '.square2/policy.json'], { cwd: repo.root });
  assert.equal(refused.code, 2, shown(refused));
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^\[S2-USAGE\] --out "\.square2\/policy\.json" names a place inside \.square2/);
  const dirItself = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1, '--out', '.square2/replay'], { cwd: repo.root });
  assert.equal(dirItself.code, 2, shown(dirItself));
  mkdirSync(join(repo.root, '.square2', 'replay'), { recursive: true });
  const ok = await cli(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1, '--out', '.square2/replay/S2-NO-VENDOR.json'], { cwd: repo.root });
  assert.equal(ok.code, 0, shown(ok));
  assert.equal(JSON.parse(readFileSync(join(repo.root, '.square2', 'replay', 'S2-NO-VENDOR.json'), 'utf8')).guardrail, 'S2-NO-VENDOR');
});

test('arguments that cannot be read and start with --: no command was read, so the line goes to standard output', async () => {
  const dir = tempDir('square2-cli-dash-');
  for (const args of [['--', 'get'], ['--', 'replay', 'x'], ['--', 'judge']]) {
    const r = await cli(args, { cwd: dir });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, /^\[S2-USAGE\] /);
    assert.equal(r.stderr, '');
  }
});

test('--help or -h before a command is S2-USAGE; alone or after a command of the table it prints the usage text', async () => {
  const dir = tempDir('square2-cli-helpfirst-');
  for (const args of [['--help', 'check'], ['--help', 'baseline', 'show'], ['-h', 'check'], ['--root', '.', '--help'], ['--help', 'judge', '--base', 'HEAD']]) {
    const r = await cli(args, { cwd: dir });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(`${r.stdout}${r.stderr}`, /^\[S2-USAGE\] /m, args.join(' '));
    assert.doesNotMatch(r.stdout, /^Usage:/m);
  }
  for (const args of [['--help'], ['-h'], ['check', '--help'], ['baseline', 'show', '-h']]) {
    const r = await cli(args, { cwd: dir });
    assert.equal(r.code, 0, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^Usage: square2 <command>/m);
  }
});
