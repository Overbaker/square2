import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { run as processRun } from '../../src/base/process.mjs';
import { runSelected, selectJourneys } from '../../src/kernel/impact.mjs';
import { runSelftest } from '../../src/kernel/run.mjs';
import { archRepo, toolRun } from '../support/repo-fixture.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { TODAY, impactRepo } from '../support/impact-fixture.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { shallowCloneOf } from '../support/learn-fixture.mjs';

after(cleanup);

const DECLARED = 'DECLARED_WORKERS';
const UNDECLARED = 'UNDECLARED_WORKERS';

/**
 * Run `work` with both variables set in the caller's environment.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withCallerEnv(work) {
  const saved = [process.env[DECLARED], process.env[UNDECLARED]];
  process.env[DECLARED] = '4';
  process.env[UNDECLARED] = '9';
  try {
    return await work();
  } finally {
    for (const [k, v] of /** @type {Array<[string, string | undefined]>} */ ([[DECLARED, saved[0]], [UNDECLARED, saved[1]]])) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('impact --run: a journey command receives a variable that policy.env declares and not an undeclared one', async () => {
  const repo = impactRepo({ edit: (m) => { m.policy.env = [DECLARED]; m.files['print-env.cjs'] = "require('node:fs').writeFileSync('env.json', JSON.stringify(process.env));\n"; } });
  writeFileSync(join(repo.root, 'unknown'), '');
  const selection = await selectJourneys({ root: repo.root, base: 'HEAD', today: TODAY });
  assert.deepEqual(selection.env, [DECLARED]);
  assert.deepEqual(selection.commands.map((c) => c.command), ['pnpm run prove']);
  /** @type {import('../../src/base/process.mjs').Run} */
  const asNode = (argv, opts) => processRun([process.execPath, 'print-env.cjs'], opts);
  const ran = await withCallerEnv(() => runSelected(selection, { run: asNode }));
  assert.equal(ran.failed, false);
  const seen = JSON.parse(readFileSync(join(repo.root, 'env.json'), 'utf8'));
  assert.equal(seen[DECLARED], '4');
  assert.equal(seen[UNDECLARED], undefined);
});

/** Reports flag.txt of the tree it is given, with the names of the two variables that it sees. */
const SEES = `const seen = ['${DECLARED}', '${UNDECLARED}'].filter((k) => process.env[k] !== undefined).join(' ');
if (require('node:fs').existsSync(process.argv[2] + '/flag.txt')) console.log(JSON.stringify({ path: 'flag.txt', subject: 'sees ' + (seen || 'none') }));
`;

test('a command engine receives a variable that policy.env declares and not an undeclared one, on the tree and in the self-test', async () => {
  const id = 'S2-SEES-ENV';
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/sees.cjs', '{root}'] } } }],
    registries: [],
    files: { 'scripts/sees.cjs': SEES, 'flag.txt': 'x\n', [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n', [`.square2/fixtures/${id}/good/other.txt`]: 'x\n' },
    edit: (m) => { m.policy.env = [DECLARED]; },
  });
  const r = await withCallerEnv(() => pipeline(repo.root));
  assert.equal(r.exitCode, 1, shown(r));
  assert.deepEqual(r.stdout, [`[${id}] flag.txt sees ${DECLARED} — Instead: ${engineGuardrail().instead}`]);
});

test('without policy.env a command engine sees neither variable', async () => {
  const spec = programSpec(0, 0);
  const id = 'S2-SEES-ENV';
  const repo = pipelineRepo({
    guardrails: [...spec.guardrails, { ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/sees.cjs', '{root}'] } } }],
    registries: [],
    files: { 'scripts/sees.cjs': SEES, 'flag.txt': 'x\n', [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n', [`.square2/fixtures/${id}/good/other.txt`]: 'x\n' },
  });
  const r = await withCallerEnv(() => pipeline(repo.root));
  assert.deepEqual(r.stdout, [`[${id}] flag.txt sees none — Instead: ${engineGuardrail().instead}`]);
});

/**
 * An impact repository whose policy declares DECLARED and whose journey command, run as node,
 * writes its environment to env.json.
 */
function envImpactRepo() {
  return impactRepo({ edit: (m) => { m.policy.env = [DECLARED]; m.files['print-env.cjs'] = "require('node:fs').writeFileSync('env.json', JSON.stringify(process.env));\n"; } });
}

/** @param {import('../../src/kernel/impact.mjs').Selection} selection @param {string} root */
async function seenBy(selection, root) {
  /** @type {import('../../src/base/process.mjs').Run} */
  const asNode = (argv, opts) => processRun([process.execPath, 'print-env.cjs'], opts);
  const ran = await withCallerEnv(() => runSelected(selection, { run: asNode }));
  assert.equal(ran.failed, false);
  return JSON.parse(readFileSync(join(root, 'env.json'), 'utf8'));
}

test('impact --files without --base: the selection carries policy.env and the journey command sees only the declared variable', async () => {
  const repo = envImpactRepo();
  const selection = await selectJourneys({ root: repo.root, files: ['packages/pkg-a/checks/pkg-a.spec'], today: TODAY });
  assert.deepEqual(selection.env, [DECLARED]);
  assert.deepEqual(selection.commands.map((c) => c.command), ['pnpm run prove']);
  const seen = await seenBy(selection, repo.root);
  assert.equal(seen[DECLARED], '4');
  assert.equal(seen[UNDECLARED], undefined);
});

test('impact with a base in a shallow clone: the selection carries policy.env and the journey command sees only the declared variable', async () => {
  const repo = envImpactRepo();
  const clone = shallowCloneOf(repo.root);
  const selection = await selectJourneys({ root: clone, base: 'HEAD', today: TODAY });
  assert.ok(selection.reasons.some((r) => r.startsWith('the clone is shallow')), selection.reasons.join('\n'));
  assert.deepEqual(selection.env, [DECLARED]);
  const seen = await seenBy(selection, clone);
  assert.equal(seen[DECLARED], '4');
  assert.equal(seen[UNDECLARED], undefined);
});

/** Reports flag.txt of the tree it is given only when the declared variable holds 4. */
const GATED = `if (process.env.${DECLARED} === '4' && require('node:fs').existsSync(process.argv[2] + '/flag.txt')) console.log(JSON.stringify({ path: 'flag.txt', subject: 'gated' }));
`;

/** @param {string[] | null} env the policy.env of the model, or none */
function gatedRepo(env) {
  const id = 'S2-GATED-ENV';
  return {
    id,
    repo: pipelineRepo({
      guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/gated.cjs', '{root}'] } } }],
      registries: [],
      files: { 'scripts/gated.cjs': GATED, 'flag.txt': 'x\n', [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n', [`.square2/fixtures/${id}/good/other.txt`]: 'x\n' },
      ...(env ? { edit: (/** @type {any} */ m) => { m.policy.env = env; } } : {}),
    }),
  };
}

test('the self-test gets the declared variable: a fixture that fires only with it passes, and without the declaration the self-test fails', async () => {
  const declared = gatedRepo([DECLARED]);
  const ok = await withCallerEnv(() => pipeline(declared.repo.root));
  assert.equal(ok.exitCode, 1, shown(ok));
  assert.deepEqual(ok.stdout, [`[${declared.id}] flag.txt gated — Instead: ${engineGuardrail().instead}`]);
  const undeclared = gatedRepo(null);
  const failed = await withCallerEnv(() => pipeline(undeclared.repo.root));
  assert.equal(failed.exitCode, 2, shown(failed));
  assert.ok(failed.stdout.some((l) => l.startsWith(`[S2-SELFTEST] ${undeclared.id} did not fire on .square2/fixtures/${undeclared.id}/bad/`)), shown(failed));
});

test('runSelftest gives the self-test the declared names: with the declaration exit 0, without it exit 2', async () => {
  const declared = gatedRepo([DECLARED]);
  const ok = await withCallerEnv(() => runSelftest({ root: declared.repo.root, today: TODAY, concurrency: 4 }));
  assert.equal(ok.exitCode, 0, [...ok.stdout, ...ok.stderr].join('\n'));
  const undeclared = gatedRepo(null);
  const failed = await withCallerEnv(() => runSelftest({ root: undeclared.repo.root, today: TODAY, concurrency: 4 }));
  assert.equal(failed.exitCode, 2);
  assert.ok(failed.stdout.some((l) => l.startsWith(`[S2-SELFTEST] ${undeclared.id} did not fire on .square2/fixtures/${undeclared.id}/bad/`)), failed.stdout.join('\n'));
});

test('the units check starts pnpm, uv and tsc with the declared names, for ARCH-UNIT and ARCH-TSCONFIG', async () => {
  const repo = archRepo((m) => { m.policy.env = [DECLARED]; });
  /** @type {Array<{ tool: string, passEnv: readonly string[] | undefined }>} */
  const seen = [];
  const real = toolRun([]);
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    const tool = argv.map((a) => basename(a)).find((a) => a === 'pnpm' || a === 'uv' || a === 'tsc' || a === 'tsc.js');
    if (tool) seen.push({ tool, passEnv: opts.passEnv });
    return real(argv, opts);
  };
  const r = await pipeline(repo.root, { run, only: ['ARCH-UNIT', 'ARCH-TSCONFIG'] });
  assert.equal(r.exitCode, 0, shown(r));
  assert.ok(seen.length > 0, 'the units check started a workspace tool');
  for (const tool of ['pnpm', 'uv', 'tsc']) assert.ok(seen.some((s) => s.tool === tool || (tool === 'tsc' && s.tool === 'tsc.js')), `${tool} started`);
  for (const s of seen) assert.deepEqual(s.passEnv, [DECLARED], s.tool);
});
