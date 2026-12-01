import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { listFiles } from '../../src/base/git.mjs';
import { writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { MAX_SINCE_COMMITS, ReplayError, needsPackages, replay, replayPolicy } from '../../src/learn/replay.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { decision, engineGuardrail } from '../support/model-fixture.mjs';
import { evidenceRepo } from '../support/evidence-fixture.mjs';
import { createRepo } from '../support/model-fixture.mjs';
import {
  CANDIDATE_ID, ENGINE_ID, TODAY, VIOLATION, candidateFiles, candidateRecord, cleanup, emptyCommits, headDay, historyRepo, oldFormatRepo, shallowCloneOf, treeState,
} from '../support/learn-fixture.mjs';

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

test('a shallow clone is [S2-HISTORY] before any commit is resolved', async () => {
  const { repo } = historyRepo();
  const clone = shallowCloneOf(repo.root);
  const err = await toolError(() => replay({ root: clone, guardrail: ENGINE_ID, commit: 'HEAD', today: TODAY }));
  assert.equal(err.code, 'S2-HISTORY');
  assert.ok(!err.line.includes(clone) && !err.line.includes(tmpdir()), err.line);
  assert.equal((await toolError(() => replay({ root: clone, guardrail: ENGINE_ID, commit: 'no-such-commit', today: TODAY }))).code, 'S2-HISTORY');
});

/** A history c0, then a side branch that adds a violation, and a merge of it into a clean main line. */
function mergeRepo() {
  const repo = createRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.git(['checkout', '-q', '-b', 'side']);
  repo.put('src/side.ts', VIOLATION);
  const side = repo.commit('side adds a violation');
  repo.git(['checkout', '-q', 'main']);
  repo.put('docs/main.md', 'main\n');
  const main = repo.commit('main line');
  repo.git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  return { repo, c0, side, main, merge: repo.git(['rev-parse', 'HEAD']) };
}

test('a merge commit is replayed against its first parent', async () => {
  const { repo, main, merge } = mergeRepo();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: merge, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: merge, fires: true }, parent: { sha: main, fires: false } });
  assert.equal(results[0]?.newly, true);
});

test('since walks the first parents of HEAD in the window, not the side branch of a merge', async () => {
  const { repo, c0, side, main, merge } = mergeRepo();
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: headDay(repo.root) });
  assert.deepEqual(results.map((r) => r.report.commit.sha), [c0, main, merge]);
  assert.ok(!results.some((r) => r.report.commit.sha === side));
});

test('since is a whole number from 1 to 3650, and a window of more than 500 commits is [S2-USAGE] with the count', async () => {
  const { repo } = historyRepo();
  for (const since of [0, 3651, 1e12, 1.5, -1, Number.MAX_SAFE_INTEGER]) {
    const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, since, today: TODAY }));
    assert.equal(err.code, 'S2-USAGE', String(since));
  }
  emptyCommits(repo.root, MAX_SINCE_COMMITS);
  const count = Number(repo.git(['rev-list', '--count', '--first-parent', 'HEAD']));
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: headDay(repo.root) }));
  assert.equal(err.code, 'S2-USAGE');
  assert.match(err.message, new RegExp(`hold ${count} first-parent commits, more than ${MAX_SINCE_COMMITS}`));
});

test('a commit of the old format is replayed with only what the replay writes', async () => {
  const { root, c0, c1 } = oldFormatRepo();
  const before = treeState(root);
  const { results } = await replay({ root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
  assert.deepEqual(treeState(root), before);
});

test('a made policy takes over a field of the current policy only where it is valid there; the engine settings come from it', () => {
  const valid = replayPolicy({ branch: 'dev', approvers: ['one'], max_exception_ttl_days: 30, protected: ['docs/**'], anchors: ['docs/*.md'], engines: { ruff: { command: ['ruff'] } }, enforcement_file: 'AGENTS.md' });
  assert.deepEqual(valid.made, {
    schema_version: 2, branch: 'dev', approvers: ['one'], protected: ['.square2/replay-anchor.md'], max_exception_ttl_days: 30, vendored_path: null, anchors: [], engines: { ruff: { command: ['ruff'] } },
  });
  assert.deepEqual(valid.engines, { ruff: { command: ['ruff'] } });
  const invalid = replayPolicy({ branch: 5, approvers: [], max_exception_ttl_days: 0, generated: 'x', engines: { nope: {} } });
  assert.deepEqual(invalid.made, { schema_version: 2, branch: 'main', approvers: ['replay'], protected: ['.square2/replay-anchor.md'], max_exception_ttl_days: 90, vendored_path: null, anchors: [] });
  assert.equal(invalid.engines, null);
});

test('the engine settings of the current policy replace the ones of the replayed commit', async () => {
  const RUFF = 'S2-RUFF-CHECK';
  const ruff = { ...engineGuardrail(), id: RUFF, proof: decision(RUFF, 'no-vendor'), check: { engine: 'ruff' }, scope: ['**/*.py'], law: 'Python code passes ruff.' };
  const repo = createRepo((m) => {
    m.guardrails.push(ruff);
    m.policy.engines = { ruff: { command: ['old-ruff'] } };
    m.files[`.square2/fixtures/${RUFF}/bad/a.py`] = 'import os\n';
    m.files[`.square2/fixtures/${RUFF}/good/a.py`] = 'x = 1\n';
  });
  const c0 = repo.git(['rev-parse', 'HEAD']);
  const policy = { ...repo.model.policy, engines: { ruff: { command: ['new-ruff'] } } };
  repo.write('policy', policy);
  repo.commit('a new ruff');
  /** @type {string[]} */
  const started = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv) => {
    started.push(/** @type {string} */ (argv[0]));
    return { code: 0, signal: null, stdout: argv.includes('--version') ? 'ruff 0.6.9\n' : '[]', stderr: '' };
  };
  await replay({ root: repo.root, guardrail: RUFF, commit: c0, today: TODAY, run }).catch((err) => {
    if (!(err instanceof ToolError)) throw err;
  });
  assert.ok(started.length > 0);
  assert.deepEqual([...new Set(started)], ['new-ruff']);
});

test('kind engine: the record of the work tree replaces the record of the commit', async () => {
  const { repo, c1 } = historyRepo();
  const changed = { ...engineGuardrail(), check: { engine: 'pattern', options: { pattern: 'never-written-anywhere' } } };
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? changed : g)) });
  repo.put(`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`, 'never-written-anywhere\n');
  repo.commit('another pattern');
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.equal(results[0]?.report.commit.fires, false);
});

test('a record of guardrails.generated.json is replaced, not doubled', async () => {
  const repo = createRepo((m) => {
    m.generated = m.guardrails.filter((g) => g.id === ENGINE_ID);
    m.guardrails = m.guardrails.filter((g) => g.id !== ENGINE_ID);
  });
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/b.ts', VIOLATION);
  const c1 = repo.commit('defect');
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY });
  assert.deepEqual(results[0]?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } });
});

test('kind builtin: the record of the commit is kept, so a clean commit does not fire for a later law', async () => {
  const SYNC = 'ARCH-SYNC';
  const repo = evidenceRepo((m) => {
    m.policy.enforcement_file = 'AGENTS.md';
    m.files['AGENTS.md'] = '# Agents\n\n<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
  });
  const write = async () => writeEnforcementBlock({ root: repo.root, model: await loadModel(repo.root, { today: TODAY }), files: await listFiles(repo.root) });
  await write();
  repo.git(['add', '-A']);
  repo.commit('block');
  repo.put('docs/note.md', 'note\n');
  const clean = repo.commit('clean');
  const guardrails = JSON.parse(repo.git(['show', 'HEAD:.square2/guardrails.json']));
  for (const g of guardrails.guardrails) if (g.id === SYNC) g.law = 'The enforcement block lists every law, in a later wording.';
  repo.write('guardrails', guardrails);
  await write();
  repo.git(['add', '-A']);
  repo.commit('a later law');
  const { results } = await replay({ root: repo.root, guardrail: SYNC, commit: clean, today: TODAY });
  assert.equal(results[0]?.report.parent.fires, false);
  assert.equal(results[0]?.report.commit.fires, false);
});

test('a write into the work tree during the replay is [S2-WROTE] naming the path, without the key of the status', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ check: { engine: 'command', options: { argv: ['node', 'check.mjs', '{root}'] } } }));
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (_argv, opts) => {
    writeFileSync(join(repo.root, 'src', 'app.ts'), 'export const app = 2;\n');
    const root = opts.extraEnv?.SQUARE2_ROOT ?? '';
    return { code: 0, signal: null, stdout: root.endsWith('/bad') ? '{"path": "src/a.ts", "subject": "eval call"}\n' : '', stderr: '' };
  };
  const err = await toolError(() => replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY, run }));
  assert.equal(err.code, 'S2-WROTE');
  assert.match(err.message, /src\/app\.ts/);
  assert.ok(!err.line.includes('\u0000') && !err.line.includes('\\u0000'), err.line);
});

test('the packages of the checkout are linked for the engines eslint, depcruise and command, not for the others', async () => {
  assert.equal(needsPackages(/** @type {any} */ (engineGuardrail())), false);
  for (const engine of ['eslint', 'depcruise', 'command']) assert.equal(needsPackages(/** @type {any} */ ({ ...engineGuardrail(), check: { engine } })), true, engine);
  assert.equal(needsPackages(/** @type {any} */ ({ kind: 'builtin', id: 'ARCH-LEDGER' })), false);
  const { repo, c1 } = historyRepo();
  repo.put('.gitignore', 'node_modules/\n');
  repo.commit('ignore');
  mkdirSync(join(repo.root, 'node_modules', 'plain'), { recursive: true });
  const files = candidateFiles(candidateRecord({ check: { engine: 'command', options: { argv: ['node', 'check.mjs'] } } }));
  /** @type {boolean[]} */
  const linked = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (_argv, opts) => {
    linked.push(existsSync(join(opts.cwd, 'node_modules', 'plain')));
    const root = opts.extraEnv?.SQUARE2_ROOT ?? '';
    return { code: 0, signal: null, stdout: root.endsWith('/bad') ? '{"path": "src/a.ts", "subject": "eval call"}\n' : '', stderr: '' };
  };
  await replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY, run });
  assert.ok(linked.length > 0 && linked.every(Boolean), JSON.stringify(linked));
});

test('a temporary directory inside the repository, or one that does not exist, is [S2-TOOL] and nothing is made', async (t) => {
  const { repo, c1 } = historyRepo();
  const saved = process.env.TMPDIR;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  const inside = join(repo.root, 'scratch');
  mkdirSync(inside);
  process.env.TMPDIR = inside;
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY }));
  assert.equal(err.code, 'S2-TOOL');
  assert.match(err.message, /the temporary directory lies inside the repository/);
  assert.deepEqual(readdirSync(inside), []);
  process.env.TMPDIR = join(inside, 'missing');
  const missing = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY }));
  assert.equal(missing.code, 'S2-TOOL');
  assert.ok(!missing.line.includes(repo.root), missing.line);
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('a candidate with the id of a guardrail of the commit never borrows the fixtures of that commit', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles({ ...engineGuardrail(), state: 'proposed', proof: null }, { bad: { 'src/a.ts': 'export const a = 1;\n' } });
  const err = await toolError(() => replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY }));
  assert.ok(err instanceof ReplayError);
  assert.ok(err.lines.some((l) => l.includes(ENGINE_ID)), err.lines.join('\n'));
  assert.equal(CANDIDATE_ID === ENGINE_ID, false);
});
