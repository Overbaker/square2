import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bin, cli, shown, simpleRepo, snapshot } from '../support/cli-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/** For every command, a valid call and the options that take a value. */
const COMMANDS = [
  { args: ['check'], options: ['--only', '--base', '--report', '--format'] },
  { args: ['judge', '--base', 'HEAD'], options: ['--head', '--report'] },
  { args: ['judge'], options: ['--base'] },
  { args: ['selftest'], options: ['--only'] },
  { args: ['explain'], options: ['--guardrail'] },
  { args: ['impact'], options: ['--base', '--run', '--files'] },
  { args: ['journeys'], options: ['--out', '--catalog'] },
  { args: ['replay', '--commit', 'HEAD'], options: ['--guardrail', '--candidate', '--fixtures', '--since', '--out'] },
  { args: ['baseline', 'grow'], options: ['--approval'] },
  { args: ['archive', 'r.json'], options: ['--sha', '--to'] },
  { args: ['vendor'], options: ['--from', '--ref'] },
  { args: ['get', 'branch'], options: ['--root'] },
];

/**
 * @param {{ root: string }} repo
 * @param {string[]} args
 * @param {RegExp} line
 */
async function refused(repo, args, line) {
  const before = snapshot(repo.root);
  const r = await cli(args, { cwd: repo.root });
  assert.equal(r.code, 2, `${JSON.stringify(args)}: ${shown(r)}`);
  assert.match(`${r.stdout}${r.stderr}`, line, `${JSON.stringify(args)}: ${shown(r)}`);
  assert.deepEqual(snapshot(repo.root), before, `${JSON.stringify(args)} wrote nothing`);
}

test('the value of an option is never empty and never starts with a dash, for every option of every command', async () => {
  const repo = simpleRepo();
  for (const { args, options } of COMMANDS) {
    for (const option of options) {
      const re = new RegExp(`^\\[S2-USAGE\\] ${option} needs a value — `, 'm');
      for (const value of ['', '-h', '-x', '-', '--json']) await refused(repo, [...args, option, value], re);
      for (const value of ['', '-x', '-']) await refused(repo, [...args, `${option}=${value}`], re);
    }
  }
});

test('check --report -h writes no file named -h and prints no usage text', () => {
  const repo = simpleRepo();
  const r = bin(['check', '--report', '-h'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] --report needs a value/);
  assert.doesNotMatch(r.stdout, /^Usage:/m);
  assert.equal(existsSync(join(repo.root, '-h')), false);
});

test('journeys --out "" writes nothing into the repository, and check --root "" does not use the current directory', async () => {
  const repo = simpleRepo();
  const before = snapshot(repo.root);
  const out = await cli(['journeys', '--out', ''], { cwd: repo.root });
  assert.equal(out.code, 2);
  assert.match(out.stdout, /^\[S2-USAGE\] --out needs a value/);
  const root = await cli(['check', '--root', ''], { cwd: repo.root });
  assert.equal(root.code, 2);
  assert.match(root.stdout, /^\[S2-USAGE\] --root needs a value/);
  assert.deepEqual(snapshot(repo.root), before);
});

test('--files takes no empty path and no path with a dash in front', async () => {
  const repo = simpleRepo();
  await refused(repo, ['impact', '--files', 'src/app.ts', ''], /^\[S2-USAGE\] --files needs a value/m);
  await refused(repo, ['impact', '--files', '-h'], /^\[S2-USAGE\] --files needs a value/m);
  await refused(repo, ['impact', '--files', '', 'src/app.ts'], /^\[S2-USAGE\] --files needs a value/m);
});

test('an empty argument is S2-USAGE: explain "" does not explain the root', async () => {
  const repo = simpleRepo();
  await refused(repo, ['explain', ''], /^\[S2-USAGE\] explain takes no empty argument — /);
  await refused(repo, ['get', ''], /^\[S2-USAGE\] get takes no empty argument — /);
  await refused(repo, ['archive', '--sha', 'a'.repeat(40), '--to', 'out', ''], /^\[S2-USAGE\] archive takes no empty argument — /);
});

test('no command is S2-USAGE unless the only argument is --help or -h; help is an unknown command', async () => {
  const dir = tempDir('square2-cli-nocommand-');
  for (const args of [[], ['--root', dir], ['--root', dir, '--help'], ['--help', '--frobnicate'], ['-h', '-h']]) {
    const r = await cli(args, { cwd: dir });
    assert.equal(r.code, 2, `${JSON.stringify(args)}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-USAGE\] /, JSON.stringify(args));
    assert.doesNotMatch(r.stdout, /^Usage:/m);
  }
  const none = await cli([], { cwd: dir });
  assert.match(none.stdout, /^\[S2-USAGE\] square2 needs a command — Instead: run square2 --help/);
  const help = await cli(['help'], { cwd: dir });
  assert.equal(help.code, 2);
  assert.match(help.stdout, /^\[S2-USAGE\] unknown command "help"/);
  assert.deepEqual(readdirSync(dir), []);
});

test('a path outside the repository is shown without the absolute path that was given', async () => {
  const repo = simpleRepo();
  const outside = join(tempDir('square2-cli-outside-'), 'elsewhere.ts');
  const r = await cli(['explain', outside], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] the path "elsewhere\.ts" lies outside the repository/);
  assert.ok(!r.stdout.includes(outside));
  const files = await cli(['impact', '--files', outside], { cwd: repo.root });
  assert.equal(files.code, 2);
  assert.ok(!files.stdout.includes(outside), files.stdout);
});
