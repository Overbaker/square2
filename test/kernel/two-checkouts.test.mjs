import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_ID, decision, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { REGISTRY, TODAY, cleanup, itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { archRepo, builtin, missingAny } from '../support/repo-fixture.mjs';
import { RUFF_FILES, ruffGuardrail } from '../support/ruff-stand-in.mjs';

after(cleanup);

const BIN = fileURLToPath(new URL('../../bin/square2.mjs', import.meta.url));
const OWN_BIN = fileURLToPath(new URL('../../node_modules/.bin', import.meta.url));

/**
 * The environment of the child: its temporary directory is `other`; tsc of this repository is found.
 * @param {string} other
 * @returns {Record<string, string | undefined>}
 */
function childEnv(other) {
  return { ...process.env, PATH: `${process.env.PATH ?? ''}${delimiter}${OWN_BIN}`, TMPDIR: other, TMP: other, TEMP: other, SQUARE2_TODAY: TODAY };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Two checkouts of the commit of `source` at different absolute paths, each checked by the tool as a
 * child process whose temporary directory is another directory, so that neither checkout lies
 * below it.
 * @param {string} source a committed repository
 * @param {string[]} [cloneArgs]
 * @returns {{ runs: Array<{ stdout: string, report: string }>, paths: string[] }}
 */
function checkTwice(source, cloneArgs = []) {
  const other = tempDir('square2-other-tmp-');
  const reports = tempDir('square2-reports-');
  /** @type {Array<{ stdout: string, report: string }>} */
  const runs = [];
  /** @type {string[]} */
  const paths = [other, reports, resolve(tmpdir()), realpathSync(tmpdir()), source];
  for (const name of ['first', 'second']) {
    const checkout = join(tempDir(`square2-${name}-`), 'nested', name === 'first' ? 'repo' : 'another-repo');
    git(tmpdir(), ['clone', '-q', ...cloneArgs, cloneArgs.length > 0 ? `file://${source}` : source, checkout]);
    paths.push(checkout);
    const report = join(reports, `${name}.json`);
    const r = spawnSync(process.execPath, [BIN, 'check', '--report', report], {
      cwd: checkout,
      encoding: 'utf8',
      env: childEnv(other),
    });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    runs.push({ stdout: r.stdout, report: readFileSync(report, 'utf8') });
  }
  return { runs, paths };
}

/**
 * @param {{ runs: Array<{ stdout: string, report: string }>, paths: string[] }} result
 * @param {readonly string[]} expected texts that standard output holds
 */
function assertSame({ runs, paths }, expected) {
  const [first, second] = /** @type {[{ stdout: string, report: string }, { stdout: string, report: string }]} */ (runs);
  assert.equal(first.stdout, second.stdout, 'the same bytes on standard output');
  assert.equal(first.report, second.report, 'the same report');
  for (const text of expected) assert.ok(first.stdout.includes(text), `${text}\n${first.stdout}`);
  for (const run of runs) {
    for (const text of [run.stdout, run.report]) {
      for (const path of paths) assert.ok(!text.includes(path), `holds ${path}:\n${text}`);
    }
  }
}

/**
 * @param {string} id
 * @param {string[]} argv
 * @returns {Record<string, any>}
 */
function command(id, argv) {
  return { ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv } }, scope: ['src/**'], instead: 'fix the command' };
}

test('Same tree at two paths: a missing command, a program that cannot be executed and a failed generator give the same bytes, and no path', () => {
  const failing = itemsRegistry('reg-items', { generator: { argv: ['node', '-e', 'console.error("in " + process.cwd() + " to " + process.argv[1]); process.exit(4)', '{out}'] } });
  const repo = pipelineRepo({
    guardrails: [command('S2-CMD-MISSING', ['{repo}/tools/missing.mjs', '{root}']), command('S2-CMD-NOEXEC', ['{repo}/tools/noexec.sh']), builtin(REGISTRY)],
    registries: [failing],
    files: {
      'tools/noexec.sh': '#!/bin/sh\necho never\n',
      '.square2/fixtures/S2-CMD-MISSING/bad/src/a.ts': 'export {};\n',
      '.square2/fixtures/S2-CMD-MISSING/good/src/a.ts': 'export {};\n',
      '.square2/fixtures/S2-CMD-NOEXEC/bad/src/a.ts': 'export {};\n',
      '.square2/fixtures/S2-CMD-NOEXEC/good/src/a.ts': 'export {};\n',
    },
  });
  assertSame(checkTwice(repo.root), [
    '[S2-ENGINE-MISSING] cannot run the command of guardrail S2-CMD-MISSING ({repo}/tools/missing.mjs): not found',
    'the command of guardrail S2-CMD-NOEXEC ({repo}/tools/noexec.sh) could not start (EACCES)',
  ]);
});

test('Same tree at two paths: a failed generator gives the same finding and report, and no path', () => {
  const failing = itemsRegistry('reg-items', { generator: { argv: ['node', '-e', 'console.error("in " + process.cwd() + " to " + process.argv[1]); process.exit(4)', '{out}'] } });
  const repo = pipelineRepo({ guardrails: [builtin(REGISTRY)], registries: [failing] });
  const other = tempDir('square2-other-tmp-');
  const runs = [];
  for (const name of ['first', 'second']) {
    const checkout = join(tempDir(`square2-${name}-`), 'repo');
    git(tmpdir(), ['clone', '-q', repo.root, checkout]);
    const report = join(other, `${name}.json`);
    const r = spawnSync(process.execPath, [BIN, 'check', '--report', report], { cwd: checkout, encoding: 'utf8', env: childEnv(other) });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(r.stdout.includes('registry reg-items: the generator failed (exited 4)'), r.stdout);
    assert.ok(r.stderr.includes('registry reg-items: in . to <out>'), r.stderr);
    for (const path of [checkout, other]) assert.ok(!r.stdout.includes(path) && !readFileSync(report, 'utf8').includes(path), path);
    runs.push({ stdout: r.stdout, report: readFileSync(report, 'utf8') });
  }
  assert.equal(runs[0]?.stdout, runs[1]?.stdout);
  assert.equal(runs[0]?.report, runs[1]?.report);
});

test('Same tree at two paths: a failed tsc gives the same bytes, and no path', { skip: missingAny('pnpm', 'uv', 'tsc') }, () => {
  const repo = archRepo();
  repo.put('tsconfig.json', '{ "files": [], "references": [{ "path": "packages/pkg-a/nonexistent.json" }] }\n');
  repo.commit('a reference that does not exist');
  const result = checkTwiceAllowing(repo.root, 1);
  assertSame(result, ['[ARCH-TSCONFIG] tsconfig.json cannot list the solution graph: tsc -b --dry --verbose --pretty false --locale en tsconfig.json exited ']);
});

test('Same tree at two paths: a shallow clone gives the same bytes, and no path', () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  const c1 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/bad.ts', "import x from 'vendor';\n");
  const c2 = repo.commit('violation');
  const replay = `.square2/replay/${ENGINE_ID}.json`;
  repo.put(replay, `${JSON.stringify({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c2, fires: true }, parent: { sha: c1, fires: false } }, null, 2)}\n`);
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof: { kind: 'failure', commit: c2, replay } } : g)) });
  repo.commit('proof');
  assertSame(checkTwice(repo.root, ['--depth', '1']), ['[S2-HISTORY] the repository is a shallow clone, so proof commits, parents and replays cannot be verified']);
});

/**
 * Like checkTwice, for a check that ends with `status`.
 * @param {string} source
 * @param {number} status
 */
function checkTwiceAllowing(source, status) {
  const other = tempDir('square2-other-tmp-');
  const reports = tempDir('square2-reports-');
  /** @type {Array<{ stdout: string, report: string }>} */
  const runs = [];
  /** @type {string[]} */
  const paths = [other, reports, resolve(tmpdir()), realpathSync(tmpdir()), source];
  for (const name of ['first', 'second']) {
    const checkout = join(tempDir(`square2-${name}-`), name === 'first' ? 'repo' : 'b');
    git(tmpdir(), ['clone', '-q', source, checkout]);
    paths.push(checkout);
    const report = join(reports, `${name}.json`);
    const r = spawnSync(process.execPath, [BIN, 'check', '--report', report], { cwd: checkout, encoding: 'utf8', env: childEnv(other) });
    assert.equal(r.status, status, r.stdout + r.stderr);
    runs.push({ stdout: r.stdout, report: readFileSync(report, 'utf8') });
  }
  return { runs, paths };
}

test('Same tree at two paths: a --version line that holds the path of the checkout gives the same report', () => {
  const repo = pipelineRepo({
    guardrails: [ruffGuardrail()],
    edit: (m) => {
      m.architecture = null;
      m.policy.engines = { ruff: { command: ['node', 'tools/ruff.mjs'] } };
    },
    files: RUFF_FILES,
  });
  const result = checkTwiceAllowing(repo.root, 0);
  assertSame(result, []);
  assert.equal(JSON.parse(result.runs[0]?.report ?? '{}').engine_versions.ruff, 'ruff 0.6.0 (./.venv/bin/ruff)');
});

test('a finding that quotes /tmp and the home directory keeps the text of the file, and the output does not depend on TMPDIR or HOME', () => {
  const home = homedir();
  const id = 'S2-NO-TMP';
  const pattern = `(/tmp|${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})/[a-z.]+`;
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'pattern', options: { pattern } }, scope: ['src/**'], instead: 'keep paths of the machine out of the source' }],
    edit: (m) => { m.architecture = null; },
    files: {
      'src/paths.ts': `export const a = "/tmp/cache"; export const b = "${home}/.ssh";\n`,
      [`.square2/fixtures/${id}/bad/src/a.ts`]: 'const x = "/tmp/a";\n',
      [`.square2/fixtures/${id}/good/src/a.ts`]: 'export {};\n',
    },
  });
  const other = tempDir('square2-other-tmp-');
  const otherHome = tempDir('square2-other-home-');
  const reports = tempDir('square2-reports-');
  /** @type {Array<{ stdout: string, report: string }>} */
  const runs = [];
  for (const [name, env] of /** @type {Array<[string, Record<string, string | undefined>]>} */ ([
    ['plain', { ...process.env, PATH: `${process.env.PATH ?? ''}${delimiter}${OWN_BIN}`, SQUARE2_TODAY: TODAY }],
    ['moved', { ...childEnv(other), HOME: otherHome }],
  ])) {
    const report = join(reports, `${name}.json`);
    const r = spawnSync(process.execPath, [BIN, 'check', '--report', report], { cwd: repo.root, encoding: 'utf8', env });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    runs.push({ stdout: r.stdout, report: readFileSync(report, 'utf8') });
  }
  const [plain, moved] = /** @type {[{ stdout: string, report: string }, { stdout: string, report: string }]} */ (runs);
  assert.equal(plain.stdout, moved.stdout);
  assert.equal(plain.report, moved.report);
  assert.deepEqual(plain.stdout.split('\n').filter((l) => l !== '').sort(), [
    `[${id}] src/paths.ts:1 matches ${home}/.ssh — Instead: keep paths of the machine out of the source`,
    `[${id}] src/paths.ts:1 matches /tmp/cache — Instead: keep paths of the machine out of the source`,
  ].sort());
  const messages = JSON.parse(plain.report).findings.map((/** @type {any} */ f) => f.message).sort();
  assert.deepEqual(messages, [`matches ${home}/.ssh`, 'matches /tmp/cache'].sort());
});

test('Same tree at two depths: a finding whose path lies outside the repository gives the same diagnostic and report', () => {
  const id = 'S2-CMD-OUTSIDE';
  const repo = pipelineRepo({
    guardrails: [{ ...command(id, ['node', '-e', 'console.log(JSON.stringify({ path: "/etc/hostname", subject: "outside" }))']), scope: ['**'] }],
    edit: (m) => { m.architecture = null; },
    files: { [`.square2/fixtures/${id}/bad/src/a.ts`]: 'export {};\n', [`.square2/fixtures/${id}/good/src/a.ts`]: 'export {};\n' },
  });
  const other = tempDir('square2-other-tmp-');
  const reports = tempDir('square2-reports-');
  /** @type {Array<{ stdout: string, report: string }>} */
  const runs = [];
  /** @type {string[]} */
  const paths = [other, reports];
  for (const [name, below] of /** @type {Array<[string, string[]]>} */ ([['shallow', ['a']], ['deep', ['x', 'y', 'z', 'b']]])) {
    const checkout = join(tempDir(`square2-${name}-`), ...below);
    git(tmpdir(), ['clone', '-q', repo.root, checkout]);
    paths.push(checkout);
    const report = join(reports, `${name}.json`);
    const r = spawnSync(process.execPath, [BIN, 'check', '--report', report], { cwd: checkout, encoding: 'utf8', env: childEnv(other) });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    runs.push({ stdout: r.stdout, report: readFileSync(report, 'utf8') });
  }
  assertSame({ runs, paths }, [`(${id}): its path lies outside the repository`]);
  assert.doesNotMatch(runs[0]?.stdout ?? '', /\.\.\//);
});
