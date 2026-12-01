import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { listFiles } from '../../src/base/git.mjs';
import { writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { runCheck } from '../../src/kernel/run.mjs';
import { MAX_FIXTURE_BYTES, ReplayError, readFixtures, replay } from '../../src/learn/replay.mjs';
import { MODEL_FILES, formatModelFile, loadModel } from '../../src/model/load.mjs';
import { evidenceRepo } from '../support/evidence-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';
import { createRepo, decision, engineGuardrail, git, tempDir } from '../support/model-fixture.mjs';
import { ENGINE_ID, TODAY, VIOLATION, candidateFiles, candidateRecord, cleanup, cloneOf, historyRepo } from '../support/learn-fixture.mjs';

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
 * @param {string} clone
 * @param {string} sha
 * @returns {Promise<number>} the exit code of a direct check of the commit
 */
async function directExit(clone, sha) {
  git(clone, ['fetch', '-q', 'origin']);
  git(clone, ['checkout', '-q', '--detach', '--force', sha]);
  git(clone, ['clean', '-ffdxq']);
  return (await runCheck({ root: clone, only: [ENGINE_ID], today: TODAY })).exitCode;
}

/**
 * Commit a broken model with `breakIt`, then repair it in the next commit, and expect the replay of
 * the broken commit to end with `[S2-MODEL]` where a direct check exits 2.
 * @param {(repo: ReturnType<typeof historyRepo>['repo']) => void} breakIt
 * @param {RegExp} line
 */
async function brokenCommit(breakIt, line) {
  const { repo } = historyRepo();
  const good = repo.git(['rev-parse', 'HEAD']);
  breakIt(repo);
  repo.git(['add', '-A']);
  const broken = repo.commit('break the model');
  repo.git(['checkout', '-q', good, '--', '.square2']);
  repo.git(['add', '-A']);
  repo.commit('repair the model');
  const clone = cloneOf(repo.root);
  assert.equal(await directExit(clone, broken), 2, 'a direct check of the broken commit cannot give a verdict');
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: broken, today: TODAY }));
  assert.ok(err instanceof ReplayError, err.line);
  assert.equal(err.code, 'S2-MODEL', err.line);
  assert.ok(err.lines.some((l) => line.test(l)), err.lines.join('\n'));
  assert.ok(!err.line.includes(repo.root), err.line);
}

/**
 * @param {string} path
 * @param {ReturnType<typeof historyRepo>['repo']} repo
 * @returns {any}
 */
function doc(repo, path) {
  return JSON.parse(repo.git(['show', `HEAD:${path}`]));
}

test('a policy with another indent is not rewritten', async () => {
  await brokenCommit((repo) => repo.put(MODEL_FILES.policy, `${JSON.stringify(doc(repo, MODEL_FILES.policy), null, 4)}\n`), /policy\.json is not in canonical form/);
});

test('a key written twice is not rewritten', async () => {
  await brokenCommit((repo) => {
    const text = formatModelFile(doc(repo, MODEL_FILES.policy));
    repo.put(MODEL_FILES.policy, text.replace('  "branch": "main",\n', '  "branch": "main",\n  "branch": "main",\n'));
  }, /policy\.json/);
});

test('records out of order are not rewritten', async () => {
  await brokenCommit((repo) => {
    const d = doc(repo, MODEL_FILES.guardrails);
    repo.put(MODEL_FILES.guardrails, `${JSON.stringify({ ...d, guardrails: [...d.guardrails].reverse() }, null, 2)}\n`);
  }, /guardrails\.json is not in canonical form/);
});

test('U+0000 in an engine command is not rewritten', async () => {
  await brokenCommit((repo) => {
    repo.put(MODEL_FILES.policy, formatModelFile({ ...doc(repo, MODEL_FILES.policy), engines: { ruff: { command: ['ruff\u0000x'] } } }));
  }, /policy\.json/);
});

test('the replayed id in both guardrail files is not made one', async () => {
  await brokenCommit((repo) => {
    repo.put(MODEL_FILES.generated, formatModelFile({ schema_version: 2, guardrails: [engineGuardrail()] }));
  }, /S2-NO-VENDOR is defined in both/);
});

test('a deleted guardrails.json is not made again', async () => {
  await brokenCommit((repo) => repo.git(['rm', '-q', '--', MODEL_FILES.guardrails]), /guardrails\.json is missing/);
});

test('a deleted policy.json while guardrails.json stays gets no made policy', async () => {
  await brokenCommit((repo) => repo.git(['rm', '-q', '--', MODEL_FILES.policy]), /policy\.json is missing/);
});

test('a current model with diagnostics ends the replay with [S2-MODEL] and its lines', async () => {
  const { repo, c1 } = historyRepo();
  repo.write('policy', { ...repo.model.policy, engines: 5 });
  const err = await toolError(() => replay({ root: repo.root, guardrail: ENGINE_ID, commit: c1, today: TODAY }));
  assert.ok(err instanceof ReplayError);
  assert.equal(err.code, 'S2-MODEL');
  assert.ok(err.lines.some((l) => l.includes('/engines')), err.lines.join('\n'));
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

/**
 * An evidence repository whose policy names AGENTS.md as the enforcement file.
 * @param {(m: any) => void} [edit]
 */
function syncBase(edit) {
  return evidenceRepo((m) => {
    m.policy.enforcement_file = 'AGENTS.md';
    m.files['AGENTS.md'] = '# Agents\n\n<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
    if (edit) edit(m);
  });
}

/** @param {{ root: string }} repo */
async function writeBlock(repo) {
  await writeEnforcementBlock({ root: repo.root, model: await loadModel(repo.root, { today: TODAY }), files: await listFiles(repo.root) });
}

test('ARCH-SYNC on a commit whose parent lacks its record is a ReplayError', async () => {
  const repo = syncBase((m) => {
    m.guardrails = m.guardrails.filter((/** @type {any} */ g) => g.id !== 'ARCH-SYNC');
  });
  const withSync = JSON.parse(repo.git(['show', 'HEAD:.square2/guardrails.json']));
  withSync.guardrails.push(builtin('ARCH-SYNC'));
  repo.write('guardrails', withSync);
  await writeBlock(repo);
  repo.git(['add', '-A']);
  const c1 = repo.commit('ARCH-SYNC with its block');
  const err = await toolError(() => replay({ root: repo.root, guardrail: 'ARCH-SYNC', commit: c1, today: TODAY }));
  assert.ok(err instanceof ReplayError, err.line);
  assert.match(err.message, /does not run ARCH-SYNC/);
});

test('ARCH-SYNC on a commit whose parent is from before the model format is a ReplayError', async () => {
  const repo = syncBase();
  await writeBlock(repo);
  repo.git(['add', '-A']);
  repo.commit('block');
  repo.git(['rm', '-q', '-r', '--', '.square2']);
  const pre = repo.commit('no model');
  repo.git(['revert', '--no-edit', pre]);
  const restored = repo.git(['rev-parse', 'HEAD']);
  const err = await toolError(() => replay({ root: repo.root, guardrail: 'ARCH-SYNC', commit: restored, today: TODAY }));
  assert.ok(err instanceof ReplayError, err.line);
  assert.match(err.message, new RegExp(`commit ${pre.slice(0, 12)} does not run ARCH-SYNC`));
});

/**
 * A repository with a ruff guardrail, and a run that records the first argument of every start.
 */
function ruffRepo() {
  const RUFF = 'S2-RUFF-PATH';
  const ruff = { ...engineGuardrail(), id: RUFF, proof: decision(RUFF, 'no-vendor'), check: { engine: 'ruff' }, scope: ['**/*.py'], law: 'Python code passes ruff.' };
  const repo = createRepo((m) => {
    m.guardrails.push(ruff);
    m.files[`.square2/fixtures/${RUFF}/bad/a.py`] = 'BAD\n';
    m.files[`.square2/fixtures/${RUFF}/good/a.py`] = 'x = 1\n';
    m.files['.gitignore'] = 'node_modules\ntools-link\n';
  });
  /** @type {string[]} */
  const started = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv) => {
    started.push(/** @type {string} */ (argv[0]));
    return { code: 0, signal: null, stdout: argv.includes('--version') ? 'ruff 0.6.9\n' : '[]', stderr: '' };
  };
  /** @param {string} command */
  const firstArgs = async (command) => {
    started.length = 0;
    repo.write('policy', { ...repo.model.policy, engines: { ruff: { command: [command] } } });
    await replay({ root: repo.root, guardrail: RUFF, commit: 'HEAD', today: TODAY, run }).catch((err) => {
      if (!(err instanceof ToolError)) throw err;
    });
    return [...new Set(started)];
  };
  return { repo, firstArgs };
}

test('an engine command is started by its real path only when that lies inside the checkout', async () => {
  const { repo, firstArgs } = ruffRepo();
  const elsewhere = tempDir('square2-elsewhere-');
  writeFileSync(join(elsewhere, 'fake.mjs'), '#!/usr/bin/env node\n');
  chmodSync(join(elsewhere, 'fake.mjs'), 0o755);
  symlinkSync(elsewhere, join(repo.root, 'tools-link'));
  const outside = await firstArgs('tools-link/fake.mjs');
  assert.equal(outside.length, 1, JSON.stringify(outside));
  assert.ok(!outside[0]?.startsWith(realpathSync(elsewhere)) && !outside[0]?.startsWith(repo.root), JSON.stringify(outside));

  mkdirSync(join(repo.root, 'node_modules', 'fake-pkg'), { recursive: true });
  mkdirSync(join(repo.root, 'node_modules', '.bin'));
  writeFileSync(join(repo.root, 'node_modules', 'fake-pkg', 'bin.mjs'), '#!/usr/bin/env node\n');
  symlinkSync('../fake-pkg/bin.mjs', join(repo.root, 'node_modules', '.bin', 'fake'));
  assert.deepEqual(await firstArgs('node_modules/.bin/fake'), [realpathSync(join(repo.root, 'node_modules', 'fake-pkg', 'bin.mjs'))]);

  mkdirSync(join(repo.root, 'tools'));
  writeFileSync(join(repo.root, 'tools', 'back.mjs'), '#!/usr/bin/env node\n');
  const back = `../${basename(repo.root)}/tools/back.mjs`;
  const roundabout = await firstArgs(back);
  assert.ok(roundabout.length === 1 && !roundabout[0]?.startsWith(repo.root), `a path that leaves the checkout as text stays as written: ${JSON.stringify(roundabout)}`);
  for (const command of ['../x/fake.mjs', 'tools/missing.mjs']) {
    const args = await firstArgs(command);
    assert.equal(args.length, 1, command);
    assert.ok(!args[0]?.startsWith(repo.root) && args[0]?.endsWith(command.replace('../', '/')), `${command}: ${JSON.stringify(args)}`);
  }
});

test('a finding line is escaped once and equals the line of a direct run', async () => {
  const { repo } = historyRepo();
  const changed = { ...engineGuardrail(), instead: 'use a\\b instead' };
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? changed : g)) });
  repo.put('src/c.ts', VIOLATION);
  const head = repo.commit('a fix text with a backslash');
  const direct = await runCheck({ root: repo.root, only: [ENGINE_ID], today: TODAY });
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: head, today: TODAY });
  assert.deepEqual(results[0]?.findings, direct.stdout.filter((l) => l.startsWith(`[${ENGINE_ID}]`)));
  assert.ok(results[0]?.findings.every((l) => l.endsWith('Instead: use a\\\\b instead')), JSON.stringify(results[0]?.findings));
});

test('the path of the checkout inside a path of the repository is not replaced', async () => {
  const repo = createRepo();
  const inner = `src${repo.root}/a.ts`;
  repo.put(inner, VIOLATION);
  const head = repo.commit('a path that holds the checkout');
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, commit: head, today: TODAY });
  assert.ok(results[0]?.findings.some((l) => l.includes(` ${inner}:1 `)), JSON.stringify(results[0]?.findings));
});

test('fixtures of a candidate: good needs a file, and a file of exactly 262,144 bytes is accepted', () => {
  const noGood = candidateFiles(candidateRecord(), { good: {} });
  assert.ok(readFixtures(noGood.fixtures, { strict: true, label: 'the fixtures' }).problems.includes('the fixtures/good holds no regular file'));
  const exact = candidateFiles(candidateRecord(), { bad: { 'src/a.ts': 'x'.repeat(MAX_FIXTURE_BYTES) } });
  assert.deepEqual(readFixtures(exact.fixtures, { strict: true, label: 'the fixtures' }).problems, []);
  const over = candidateFiles(candidateRecord(), { bad: { 'src/a.ts': 'x'.repeat(MAX_FIXTURE_BYTES + 1) } });
  assert.ok(readFixtures(over.fixtures, { strict: true, label: 'the fixtures' }).problems.some((p) => p.includes(`holds ${MAX_FIXTURE_BYTES + 1} bytes`)));
});
