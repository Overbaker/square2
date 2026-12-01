import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { listFiles } from '../../src/base/git.mjs';
import { writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { runCheck } from '../../src/kernel/run.mjs';
import { ROOT_LABEL, ReplayError, needsPackages, replay, replayPolicy } from '../../src/learn/replay.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { evidenceRepo } from '../support/evidence-fixture.mjs';
import { baselineOf } from '../support/kernel-fixture.mjs';
import { createRepo, decision, engineGuardrail } from '../support/model-fixture.mjs';
import { ENGINE_ID, TODAY, VIOLATION, candidateFiles, candidateRecord, cleanup, historyRepo } from '../support/learn-fixture.mjs';

after(cleanup);

/**
 * @param {() => Promise<unknown>} work
 * @returns {Promise<ToolError>}
 */
async function toolError(work) {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err instanceof Error ? err.stack : String(err)}`);
    return err;
  }
  assert.fail('expected a ToolError');
}

/**
 * Replay the engine guardrail on the commit and expect the load of its model to fail.
 * @param {{ root: string }} repo
 * @param {string} sha
 */
async function expectModelError(repo, sha) {
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: sha, today: TODAY }));
  assert.ok(err instanceof ReplayError, err.line);
  assert.equal(err.code, 'S2-MODEL', err.line);
  assert.ok(!err.line.includes(repo.root), err.line);
  return err;
}

test('a .square2 of the commit that is a link is not repaired: the load names it', async () => {
  const { repo } = historyRepo();
  repo.git(['mv', '.square2', 'model-store']);
  symlinkSync('model-store', join(repo.root, '.square2'));
  repo.git(['add', '-A']);
  const sha = repo.commit('the model behind a link');
  repo.git(['revert', '--no-edit', sha]);
  const err = await expectModelError(repo, sha);
  assert.ok(err.lines.some((l) => l.includes('.square2 is not a directory')), err.lines.join('\n'));
});

test('a policy of the commit that is a link is not replaced by a made policy', async () => {
  const { repo } = historyRepo();
  repo.git(['mv', '.square2/policy.json', '.square2/policy-real.json']);
  symlinkSync('policy-real.json', join(repo.root, '.square2', 'policy.json'));
  repo.git(['add', '-A']);
  const sha = repo.commit('the policy behind a link');
  repo.git(['revert', '--no-edit', sha]);
  const err = await expectModelError(repo, sha);
  assert.ok(err.lines.some((l) => l.includes('.square2/policy.json')), err.lines.join('\n'));
});

test('a field of the commit\'s policy with a wrong form stays as it is', async () => {
  const { repo } = historyRepo();
  repo.write('policy', { ...repo.model.policy, anchors: 'docs/decisions.md' });
  const sha = repo.commit('anchors is no list');
  repo.git(['revert', '--no-edit', sha]);
  const err = await expectModelError(repo, sha);
  assert.ok(err.lines.some((l) => l.includes('/anchors')), err.lines.join('\n'));
});

/**
 * A repository with ARCH-SYNC in `state`, its enforcement block written and committed (`block`),
 * and a later commit (`stale`) that changes a law without writing the block again.
 * @param {string} state
 */
async function syncRepo(state) {
  const repo = evidenceRepo((m) => {
    m.policy.enforcement_file = 'AGENTS.md';
    m.files['AGENTS.md'] = '# Agents\n\n<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
    for (const g of m.guardrails) if (g.id === 'ARCH-SYNC') g.state = state;
  });
  await writeEnforcementBlock({ root: repo.root, model: await loadModel(repo.root, { today: TODAY }), files: await listFiles(repo.root) });
  repo.git(['add', '-A']);
  const block = repo.commit('block');
  const doc = JSON.parse(repo.git(['show', 'HEAD:.square2/guardrails.json']));
  for (const g of doc.guardrails) if (g.id === ENGINE_ID) g.law = 'Application code never imports the vendor package.';
  repo.write('guardrails', doc);
  const stale = repo.commit('a law changes, the block does not');
  return { repo, block, stale };
}

test('a built-in guardrail that the commit runs in observe keeps its state, so ARCH-SYNC fires newly', async () => {
  const { repo, block, stale } = await syncRepo('observe');
  const { results } = await replay({ root: repo.root, guardrail: 'ARCH-SYNC', commit: stale, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: 'ARCH-SYNC', commit: { sha: stale, fires: true }, parent: { sha: block, fires: false } });
  assert.equal(results[0]?.newly, true);
});

test('ARCH-SYNC on a commit whose model does not run it is a ReplayError that says so', async () => {
  const { repo, stale } = await syncRepo('proposed');
  const err = await toolError(() => replay({ root: repo.root, guardrail: 'ARCH-SYNC', commit: stale, today: TODAY }));
  assert.ok(err instanceof ReplayError);
  assert.match(err.message, /does not run ARCH-SYNC/);
});

test('the error of a pipeline that could not judge comes from its diagnostics, not from the first line of output', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ id: 'S2-AAA-FIRST', check: { engine: 'command', options: { argv: ['node', 'check.mjs'] } } }));
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (_argv, opts) => {
    const root = opts.extraEnv?.SQUARE2_ROOT ?? '';
    if (root === opts.cwd) writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const app = 3;\n');
    return { code: 0, signal: null, stdout: root.endsWith('/good') ? '' : '{"path": "src/app.ts", "subject": "a finding"}\n', stderr: '' };
  };
  const err = await toolError(() => replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY, run }));
  assert.ok(err instanceof ReplayError);
  assert.equal(err.code, 'S2-WROTE', err.line);
  assert.ok(err.lines.every((l) => l.startsWith('[S2-WROTE]')), err.lines.join('\n'));
});

test('a made policy takes over generated only when every glob of it compiles', () => {
  assert.equal(replayPolicy({ generated: ['dist/**', 'src/*a*b*c*d'] }).made.generated, undefined);
  assert.deepEqual(replayPolicy({ generated: ['dist/**'] }).made.generated, ['dist/**']);
});

test('needsPackages: package engines and the built-in unit checks, nothing else', () => {
  /** @type {Array<[Record<string, any>, boolean]>} */
  const cases = [
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'eslint' } }, true],
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'depcruise' } }, true],
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'command' } }, true],
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'pattern' } }, false],
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'ruff' } }, false],
    [{ id: 'S2-X-Y', kind: 'engine', check: { engine: 'suppressions' } }, false],
    [{ id: 'ARCH-UNIT', kind: 'builtin' }, true],
    [{ id: 'ARCH-TSCONFIG', kind: 'builtin' }, true],
    [{ id: 'ARCH-EXPORTS', kind: 'builtin' }, true],
    [{ id: 'ARCH-SYNC', kind: 'builtin' }, false],
    [{ id: 'ARCH-REGISTRY', kind: 'builtin' }, false],
    [{ id: 'S2-X-Y', kind: 'external', check: { external: 'test' } }, false],
  ];
  for (const [record, expected] of cases) assert.equal(needsPackages(/** @type {any} */ (record)), expected, JSON.stringify(record));
});

const FAKE_RUFF = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('ruff 0.6.9'); process.exit(0); }
const files = args.slice(args.indexOf('--') + 1);
const out = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  if (text.includes('CRASH')) { console.error('failed in ' + process.argv[1]); process.exit(3); }
  if (text.includes('BAD')) out.push({ code: 'E999X', message: 'bad line', filename: file, location: { row: 1, column: 1 } });
}
console.log(JSON.stringify(out));
`;

test('an engine command that is a relative path to a script of the checkout runs that script; no line holds the checkout', async () => {
  const RUFF = 'S2-RUFF-LOCAL';
  const ruff = { ...engineGuardrail(), id: RUFF, proof: decision(RUFF, 'no-vendor'), check: { engine: 'ruff' }, scope: ['**/*.py'], law: 'Python code passes ruff.' };
  const repo = createRepo((m) => {
    m.guardrails.push(ruff);
    m.files[`.square2/fixtures/${RUFF}/bad/a.py`] = 'BAD\n';
    m.files[`.square2/fixtures/${RUFF}/good/a.py`] = 'x = 1\n';
  });
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('app/a.py', 'BAD\n');
  const c1 = repo.commit('a bad python file');
  repo.put('app/b.py', 'CRASH\n');
  const c2 = repo.commit('a file that the tool cannot take');
  mkdirSync(join(repo.root, 'tools'));
  writeFileSync(join(repo.root, 'tools', 'fake-ruff.mjs'), FAKE_RUFF);
  chmodSync(join(repo.root, 'tools', 'fake-ruff.mjs'), 0o755);
  repo.git(['add', '-A']);
  repo.write('policy', { ...repo.model.policy, engines: { ruff: { command: ['tools/fake-ruff.mjs'] } } });
  repo.commit('the tool of the checkout');
  /** @type {string[]} */
  const notices = [];
  const { results } = await replay({ root: repo.root, guardrail: RUFF, commit: c1, today: TODAY, notice: (l) => notices.push(l) });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: RUFF, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
  for (const line of [...(results[0]?.findings ?? []), ...notices]) assert.ok(!line.includes(repo.root), line);
  /** @type {string[]} */
  const crashNotices = [];
  const err = await toolError(() => replay({ root: repo.root, guardrail: RUFF, commit: c2, today: TODAY, notice: (l) => crashNotices.push(l) }));
  for (const line of [err.line, ...(/** @type {any} */ (err).lines ?? [])]) assert.ok(!line.includes(repo.root), line);
  assert.ok(err.line.includes('[S2-ENGINE-FAILED] ruff exited 3 — ') && !err.line.includes('fake-ruff.mjs'), err.line);
  assert.deepEqual(crashNotices.filter((l) => l.startsWith('ruff: ')), [`ruff: failed in ${ROOT_LABEL}/tools/fake-ruff.mjs`], crashNotices.join('\n'));
});

test('a finding that the commit\'s own baseline holds still fires', async () => {
  const repo = createRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/b.ts', VIOLATION);
  const checked = await runCheck({ root: repo.root, only: [ENGINE_ID], today: TODAY });
  const findings = /** @type {any[]} */ (checked.report.findings);
  assert.equal(findings.length, 1);
  repo.write('baseline', baselineOf(findings));
  const c1 = repo.commit('a violation with its baseline entry');
  assert.equal((await runCheck({ root: repo.root, only: [ENGINE_ID], today: TODAY })).exitCode, 0);
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
});
