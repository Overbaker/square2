import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDocument } from '../../src/base/canonical-json.mjs';
import { VERSION } from '../../src/base/version.mjs';
import { VIOLATION, bin, cli, reportErrors, shown, simpleRepo, snapshot, write } from '../support/cli-fixture.mjs';
import { git, tempDir } from '../support/model-fixture.mjs';
import { RECORDED_REPORT, cleanup, copyMiniRepoV2, edit, gitFixed } from '../support/pipeline-fixture.mjs';

after(cleanup);

const TYPESCRIPT = /** @type {{ version: string }} */ (JSON.parse(readFileSync(new URL('../../node_modules/typescript/package.json', import.meta.url), 'utf8'))).version;
const LINE = /^\[[A-Z0-9-]+\] [^\n]+ — Instead: [^\n]+$/;

/** @returns {string} the recorded report of the mini repository with the versions of this tool and of TypeScript */
function recorded() {
  const doc = JSON.parse(readFileSync(RECORDED_REPORT, 'utf8'));
  doc.tool.version = VERSION;
  doc.engine_versions.suppressions = `typescript ${TYPESCRIPT}`;
  return canonicalDocument(doc);
}

/**
 * @param {string} text
 * @param {string[]} roots
 */
function assertNoMachinePath(text, roots) {
  for (const r of [...roots, tmpdir()]) assert.ok(!text.includes(r), `holds ${r}`);
}

test('golden: check --report on the mini repository writes the recorded report whole, outside the tree, and the same bytes twice', async () => {
  const dir = copyMiniRepoV2();
  const out = tempDir('square2-cli-report-');
  const path = join(out, 'r.json');
  const before = snapshot(dir);
  const first = await cli(['check', '--report', path], { cwd: dir, fakes: true });
  assert.equal(first.code, 0, shown(first));
  assert.equal(first.stdout, '');
  assert.equal(first.stderr, 'square2: ok (6 guardrails, 8 findings, all baselined, excepted or advisory)\n');
  const text = readFileSync(path, 'utf8');
  assert.equal(text, recorded());
  assert.deepEqual(reportErrors(JSON.parse(text)), []);
  assert.deepEqual(readdirSync(out), ['r.json'], 'no temporary file is left beside the report');
  assertNoMachinePath(text, [dir, out]);
  assert.deepEqual(snapshot(dir), before, 'check wrote nothing into the tree');
  writeFileSync(path, 'an older report\n');
  const second = await cli(['check', '--report', path], { cwd: dir, fakes: true });
  assert.equal(second.code, 0);
  assert.equal(readFileSync(path, 'utf8'), text, 'Same tree twice: the same bytes, and the old file is replaced');
});

test('the report is written relative to the current directory, and a report that cannot be written is S2-TOOL with the path as given', async () => {
  const dir = copyMiniRepoV2();
  const sub = join(dir, 'apps');
  const r = await cli(['check', '--only', 'S2-ROUTE-*', '--report', '../r.json'], { cwd: sub, fakes: true });
  assert.equal(r.code, 0, shown(r));
  assert.ok(existsSync(join(dir, 'r.json')));
  const missing = await cli(['check', '--only', 'S2-ROUTE-*', '--report', 'no/such/dir/r.json'], { cwd: dir, fakes: true });
  assert.equal(missing.code, 2, shown(missing));
  assert.match(missing.stdout, /^\[S2-TOOL\] cannot write no\/such\/dir\/r\.json \(ENOENT\) — Instead: /m);
  assert.equal(existsSync(join(dir, 'no')), false, 'no directory is made');
  const locked = tempDir('square2-cli-locked-');
  chmodSync(locked, 0o500);
  try {
    const denied = await cli(['check', '--only', 'S2-ROUTE-*', '--report', join(locked, 'r.json')], { cwd: dir, fakes: true });
    if (process.getuid?.() !== 0) {
      assert.equal(denied.code, 2, shown(denied));
      assert.deepEqual(readdirSync(locked), []);
    }
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('check writes no report unless --report is given', async () => {
  const dir = copyMiniRepoV2();
  const before = snapshot(dir);
  const r = await cli(['check'], { cwd: dir, fakes: true });
  assert.equal(r.code, 0, shown(r));
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(readdirSync(join(dir, '.git')).filter((n) => n.startsWith('square2')), []);
});

test('New finding: exit 1, the finding on standard output and the closing line on standard error; exit 0 once it is gone', async () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/store.ts', "import { WebSocket } from 'ws';\nexport const s = WebSocket;\n");
  const bad = await cli(['check'], { cwd: dir, fakes: true });
  assert.equal(bad.code, 1, shown(bad));
  assert.equal(bad.stdout, '[S2-DEP-NO-VENDOR] apps/web/src/store.ts imports ws — Instead: use the platform adapters instead of vendor SDKs\n');
  assert.equal(bad.stderr, 'square2: failed (1 new, 0 stale)\n');
  write(dir, 'apps/web/src/store.ts', 'export const s = 1;\n');
  assert.equal((await cli(['check'], { cwd: dir, fakes: true })).code, 0);
});

test('Observe only: exit 0, and the finding goes to standard error with the prefix advisory', async () => {
  const repo = simpleRepo((m) => { m.guardrails = m.guardrails.map((g) => (g.id === 'S2-NO-VENDOR' ? { ...g, state: 'observe' } : g)); });
  repo.put('src/b.ts', VIOLATION);
  const r = await cli(['check'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^advisory \[S2-NO-VENDOR\] src\/b\.ts:1 matches from 'vendor' — Instead: import the port in src\/ports instead$/m);
});

test('Fixed violation, entry left: exit 1 with S2-BASELINE-STALE, and exit 0 after baseline shrink', async () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/db.ts', 'export const pool = null;\n');
  const stale = await cli(['check'], { cwd: dir, fakes: true });
  assert.equal(stale.code, 1, shown(stale));
  assert.match(stale.stdout, /^\[S2-BASELINE-STALE\] apps\/web\/src\/db\.ts the baseline lists 1 of S2-DEP-NO-VENDOR \(pg\), the tree has 0 — Instead: run square2 baseline shrink$/m);
  const shrunk = await cli(['baseline', 'shrink'], { cwd: dir, fakes: true });
  assert.equal(shrunk.code, 0, shown(shrunk));
  assert.equal(shrunk.stdout, 'baseline: 7 -> 6 entries\n');
  const doc = JSON.parse(readFileSync(join(dir, '.square2', 'baseline.json'), 'utf8'));
  assert.ok(!doc.entries.some((/** @type {any} */ e) => e.guardrail === 'S2-DEP-NO-VENDOR'));
  assert.equal((await cli(['check'], { cwd: dir, fakes: true })).code, 0);
});

test('Expired exception: the finding is new and check exits 1; exceptions lint names the exception', async () => {
  const dir = copyMiniRepoV2();
  const env = { SQUARE2_TODAY: '2027-01-16' };
  const r = await cli(['check'], { cwd: dir, fakes: true, env });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[S2-SUPPRESS-UNREGISTERED\] apps\/web\/legacy\/old\.ts:1 has suppression eslint-disable — Instead: /m);
  assert.match(r.stderr, /^notice: exception E-0001 of S2-SUPPRESS-UNREGISTERED expired on 2027-01-15, so it covers nothing$/m);
  const lint = await cli(['exceptions', 'lint'], { cwd: dir, env });
  assert.equal(lint.code, 1, shown(lint));
  assert.equal(lint.stdout, '[S2-EXCEPTION-EXPIRED] exception E-0001 of S2-SUPPRESS-UNREGISTERED expired on 2027-01-15, so it covers nothing — Instead: remove it from .square2/exceptions.json, or fix the findings it covered\n');
  const fresh = await cli(['exceptions', 'lint'], { cwd: dir });
  assert.equal(fresh.code, 0);
  assert.equal(fresh.stdout, 'exceptions: 1 valid, none expired\n');
});

test('Narrowed plan: check --only gives a report with plan mode only and runs only the matching guardrails', async () => {
  const dir = copyMiniRepoV2();
  const path = join(tempDir('square2-cli-only-'), 'r.json');
  const r = await cli(['check', '--only', 'S2-DEP-*,S2-ROUTE-*', '--report', path], { cwd: dir, fakes: true });
  assert.equal(r.code, 0, shown(r));
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(doc.plan, { mode: 'only', only: ['S2-DEP-*', 'S2-ROUTE-*'], guardrails: ['S2-DEP-NO-VENDOR', 'S2-ROUTE-LANES'] });
  assert.deepEqual(reportErrors(doc), []);
  const none = await cli(['check', '--only', 'S2-NOPE-*'], { cwd: dir, fakes: true });
  assert.equal(none.code, 2, shown(none));
  for (const l of none.stdout.trim().split('\n')) assert.match(l, LINE);
  const noneLine = '[S2-USAGE] --only "S2-NOPE-*" matches no guardrail that check runs \u2014 Instead: name a guardrail of kind engine or builtin in observe or enforce\n';
  assert.equal(none.stdout, noneLine);
  const selftest = await cli(['selftest', '--only', 'S2-NOPE-*'], { cwd: dir, fakes: true });
  assert.equal(selftest.code, 2, shown(selftest));
  assert.equal(selftest.stdout, noneLine);
});

test('the real binary with --only runs the engines it needs and writes the report', () => {
  const dir = copyMiniRepoV2();
  const path = join(tempDir('square2-cli-bin-'), 'r.json');
  const r = bin(['check', '--only', 'S2-SUPPRESS-*,S2-ROUTE-*', '--report', path], { cwd: dir });
  assert.equal(r.code, 0, shown(r));
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(doc.plan.guardrails, ['S2-ROUTE-LANES', 'S2-SUPPRESS-BARE', 'S2-SUPPRESS-UNREGISTERED']);
  assert.equal(doc.head_sha, gitFixed(dir, ['rev-parse', 'HEAD']));
  assert.deepEqual(reportErrors(doc), []);
});

test('git environment variables of the caller do not redirect check to another repository', () => {
  const dir = copyMiniRepoV2();
  const other = copyMiniRepoV2();
  gitFixed(other, ['commit', '-q', '--allow-empty', '-m', 'other']);
  const path = join(tempDir('square2-cli-gitdir-'), 'r.json');
  const r = bin(['check', '--only', 'S2-SUPPRESS-*', '--report', path], { cwd: dir, env: { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other } });
  assert.equal(r.code, 0, shown(r));
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).head_sha, gitFixed(dir, ['rev-parse', 'HEAD']));
});

test('Missing engine: without dependency-cruiser and eslint the real binary exits 2 with S2-ENGINE-MISSING', () => {
  const dir = copyMiniRepoV2();
  const r = bin(['check'], { cwd: dir });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-ENGINE-MISSING\] dependency-cruiser is not installed in the repository \(node_modules\/dependency-cruiser\) — Instead: /m);
  for (const l of r.stdout.trim().split('\n')) assert.match(l, LINE);
  assert.match(r.stderr, /square2: cannot give a verdict \(\d+ problem\(s\)\)\n$/);
});

test('a --base that does not resolve is S2-HISTORY, also when no planned check needs the base, and without --report no report is written', async () => {
  const dir = copyMiniRepoV2();
  for (const base of ['f'.repeat(40), 'no-such-branch']) {
    const path = join(dir, 'r.json');
    const r = await cli(['check', `--base=${base}`], { cwd: dir, fakes: true });
    assert.equal(r.code, 2, `${base}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-HISTORY\] the base ".*" does not name a commit of this repository — Instead: /);
    assert.equal(existsSync(path), false);
  }
  const ok = await cli(['check', '--base', 'HEAD', '--only', 'S2-ROUTE-*'], { cwd: dir, fakes: true });
  assert.equal(ok.code, 0, shown(ok));
});

test('--format github: annotations on standard output and a step summary', async () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/store.ts', "import { WebSocket } from 'ws';\n");
  const summary = join(tempDir('square2-cli-summary-'), 'summary.md');
  const r = await cli(['check', '--format', 'github'], { cwd: dir, fakes: true, env: { GITHUB_STEP_SUMMARY: summary } });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^::error file=apps\/web\/src\/store\.ts,title=S2-DEP-NO-VENDOR::\[S2-DEP-NO-VENDOR\] apps\/web\/src\/store\.ts imports ws — Instead: /m);
  const md = readFileSync(summary, 'utf8');
  assert.match(md, /^## square² check: failed \(exit 1\)$/m);
  assert.match(md, /^\| S2-DEP-NO-VENDOR \| enforce \| 2 \| 1 \| 1 \| 0 \| 0 \| no \|$/m);
  const plain = await cli(['check', '--format=github'], { cwd: dir, fakes: true });
  assert.equal(plain.code, 1, 'without GITHUB_STEP_SUMMARY only the annotations are added');
});

test('--cache-report keeps the report of a clean HEAD under the git directory, and archive publishes it', async () => {
  const dir = copyMiniRepoV2();
  const sha = gitFixed(dir, ['rev-parse', 'HEAD']);
  const dirty = tempDir('square2-cli-dirty-');
  write(dir, 'notes.txt', 'untracked\n');
  const notCached = await cli(['check', '--cache-report'], { cwd: dir, fakes: true });
  assert.equal(notCached.code, 0, shown(notCached));
  assert.match(notCached.stderr, /^notice: report not cached: only the finished check of a clean HEAD with the whole plan is kept$/m);
  rmSync(join(dir, 'notes.txt'));
  const narrowed = await cli(['check', '--cache-report', '--only', 'S2-ROUTE-*'], { cwd: dir, fakes: true });
  assert.match(narrowed.stderr, /^notice: report not cached/m);
  const cached = await cli(['check', '--cache-report'], { cwd: dir, fakes: true });
  assert.equal(cached.code, 0, shown(cached));
  assert.match(cached.stderr, new RegExp(`^notice: report cached for ${sha.slice(0, 12)}$`, 'm'));
  const cacheDir = join(dir, '.git', 'square2-reports', sha);
  const files = readdirSync(cacheDir);
  assert.equal(files.length, 1);
  assert.equal(readFileSync(join(cacheDir, /** @type {string} */ (files[0])), 'utf8'), recorded());
  assert.equal(git(dir, ['status', '--porcelain']), '');

  const archive = join(dirty, 'archive');
  const published = await cli(['archive', '--sha', sha, '--to', archive, join(cacheDir, /** @type {string} */ (files[0]))], { cwd: dir });
  assert.equal(published.code, 0, shown(published));
  assert.deepEqual(readdirSync(archive), files);
  assert.deepEqual(readdirSync(cacheDir), []);
  write(dirty, 'broken.json', '{"schema_version": 2');
  const left = await cli(['archive', '--sha', sha, '--to', 'archive', 'broken.json'], { cwd: dirty });
  assert.equal(left.code, 1, shown(left));
  assert.equal(left.stderr, 'square2 archive: broken.json not archived: it is no complete JSON document\n');
  assert.ok(existsSync(join(dirty, 'broken.json')));
});

test('a failure of the cache is one notice and keeps the exit code of the check', async () => {
  const dir = copyMiniRepoV2();
  writeFileSync(join(dir, '.git', 'square2-reports'), 'a file');
  const r = await cli(['check', '--cache-report'], { cwd: dir, fakes: true });
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stderr, /^notice: \[S2-TOOL\] report not cached: \.git\/square2-reports is no directory — Instead: /m);
});

test('an invalid model is exit 2 with one S2-MODEL line for each problem', async () => {
  const dir = copyMiniRepoV2();
  edit(dir, '.square2/guardrails.json', (t) => t.replace('"instead": "use the logger"', '"instead": ""'));
  const r = await cli(['check'], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  for (const l of r.stdout.trim().split('\n')) assert.match(l, /^\[S2-MODEL\] \.square2\/guardrails\.json /);
});

test('a repository with JS/TS files in scope and no typescript exits 2 with S2-ENGINE-MISSING', () => {
  const dir = copyMiniRepoV2();
  const r = bin(['check', '--only', 'S2-SUPPRESS-*'], { cwd: dir, env: { SQUARE2_TYPESCRIPT: '' } });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-ENGINE-MISSING\] suppressions needs typescript — Instead: /m);
});

test('--only of blanks or empty globs is S2-USAGE and nothing runs', async () => {
  const dir = copyMiniRepoV2();
  for (const only of ['   ', ' , ']) {
    const r = await cli(['check', '--only', only], { cwd: dir, fakes: true });
    assert.equal(r.code, 2, JSON.stringify(only));
    assert.match(r.stdout, /^\[S2-USAGE\] --only ".*" holds an empty id glob/);
    assert.equal(r.stderr, '');
  }
});
