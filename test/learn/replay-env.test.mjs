import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { replay, replayPolicy } from '../../src/learn/replay.mjs';
import { TODAY, baseModel, cleanup, decision, engineGuardrail, git, modelTexts, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const ID = 'S2-NEEDS-ENV';
const NAME = 'DECLARED_WORKERS';

/** Exits 3 without the declared variable; else reports src/b.ts of the tree it is given when it exists. */
const NEEDS = `const { existsSync } = require('node:fs');
if (process.env.${NAME} !== '4') { console.error('${NAME} is not set'); process.exit(3); }
if (existsSync(process.argv[2] + '/src/b.ts')) console.log(JSON.stringify({ path: 'src/b.ts', subject: 'b' }));
`;

/** @param {string} root @param {Record<string, string>} files */
function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/**
 * c0 and c1 have no model (c1 adds src/b.ts); c2 adopts a model whose policy declares the variable
 * and whose command guardrail needs it.
 */
function repoWithoutModelBefore() {
  const root = join(tempDir('square2-replay-env-'), 'repo');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  put(root, { 'src/app.ts': 'export const app = 1;\n', 'scripts/needs.cjs': NEEDS });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'clean']);
  put(root, { 'src/b.ts': 'export const b = 1;\n' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'b']);
  const c1 = git(root, ['rev-parse', 'HEAD']);
  const m = baseModel();
  m.policy.env = [NAME];
  m.guardrails.push({ ...engineGuardrail(), id: ID, proof: decision(ID, 'no-vendor'), scope: ['src/**'], check: { engine: 'command', options: { argv: ['node', 'scripts/needs.cjs', '{root}'] } } });
  Object.assign(m.files, { [`.square2/fixtures/${ID}/bad/src/b.ts`]: 'x\n', [`.square2/fixtures/${ID}/good/src/a.ts`]: 'x\n' });
  put(root, modelTexts(m));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'adopt']);
  return { root, c1 };
}

test('replay on a commit without a policy carries over policy.env, so a command that needs a declared variable runs', async () => {
  const { root, c1 } = repoWithoutModelBefore();
  const saved = process.env[NAME];
  process.env[NAME] = '4';
  try {
    const { results } = await replay({ root, guardrail: ID, commit: c1, today: TODAY });
    assert.equal(results[0]?.report.commit.fires, true);
    assert.equal(results[0]?.report.parent.fires, false);
    assert.equal(results[0]?.newly, true);
  } finally {
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
  }
});

test('replayPolicy takes env over only where every name is one the model may declare', () => {
  assert.deepEqual(replayPolicy({ env: [NAME] }).made.env, [NAME]);
  assert.equal(replayPolicy({ env: [NAME, 'LD_PRELOAD'] }).made.env, undefined);
  assert.equal(replayPolicy({ env: ['NPM_TOKEN'] }).made.env, undefined);
  assert.equal(replayPolicy({ env: ['1BAD'] }).made.env, undefined);
});

/** Reports src/b.ts of the tree it is given, with the names of the two variables that it sees. */
const SEES = `const seen = ['DECLARED_A', 'DECLARED_B'].filter((k) => process.env[k] !== undefined).join(' ');
if (require('node:fs').existsSync(process.argv[2] + '/src/b.ts')) console.log(JSON.stringify({ path: 'src/b.ts', subject: 'sees ' + (seen || 'none') }));
`;

test('replay on a commit with its own policy uses the names of that commit, not those of the work tree', async () => {
  const id = 'S2-SEES-ENV';
  const root = join(tempDir('square2-replay-own-env-'), 'repo');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  const m = baseModel();
  m.policy.env = ['DECLARED_A'];
  m.guardrails.push({ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), scope: ['src/**'], check: { engine: 'command', options: { argv: ['node', 'scripts/sees.cjs', '{root}'] } } });
  Object.assign(m.files, { 'scripts/sees.cjs': SEES, [`.square2/fixtures/${id}/bad/src/b.ts`]: 'x\n', [`.square2/fixtures/${id}/good/src/a.ts`]: 'x\n' });
  put(root, modelTexts(m));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'model with DECLARED_A']);
  put(root, { 'src/b.ts': 'export const b = 1;\n' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'b']);
  const c1 = git(root, ['rev-parse', 'HEAD']);
  m.policy.env = ['DECLARED_B'];
  put(root, { '.square2/policy.json': modelTexts(m)['.square2/policy.json'] ?? '' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'the work tree declares DECLARED_B']);
  const saved = [process.env.DECLARED_A, process.env.DECLARED_B];
  process.env.DECLARED_A = 'a';
  process.env.DECLARED_B = 'b';
  try {
    const { results } = await replay({ root, guardrail: id, commit: c1, today: TODAY });
    assert.equal(results[0]?.report.commit.fires, true);
    assert.deepEqual(results[0]?.findings, [`[${id}] src/b.ts sees DECLARED_A — Instead: ${engineGuardrail().instead}`]);
  } finally {
    for (const [k, v] of /** @type {Array<[string, string | undefined]>} */ ([['DECLARED_A', saved[0]], ['DECLARED_B', saved[1]]])) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('replay on a commit whose own policy has no env sees no declared variable, though the work tree declares one', async () => {
  const id = 'S2-SEES-ENV';
  const root = join(tempDir('square2-replay-no-env-'), 'repo');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  const m = baseModel();
  m.guardrails.push({ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), scope: ['src/**'], check: { engine: 'command', options: { argv: ['node', 'scripts/sees.cjs', '{root}'] } } });
  Object.assign(m.files, { 'scripts/sees.cjs': SEES, [`.square2/fixtures/${id}/bad/src/b.ts`]: 'x\n', [`.square2/fixtures/${id}/good/src/a.ts`]: 'x\n' });
  put(root, modelTexts(m));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'model without env']);
  put(root, { 'src/b.ts': 'export const b = 1;\n' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'b']);
  const c1 = git(root, ['rev-parse', 'HEAD']);
  m.policy.env = ['DECLARED_A'];
  put(root, { '.square2/policy.json': modelTexts(m)['.square2/policy.json'] ?? '' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'the work tree declares DECLARED_A']);
  const saved = process.env.DECLARED_A;
  process.env.DECLARED_A = 'a';
  try {
    const { results } = await replay({ root, guardrail: id, commit: c1, today: TODAY });
    assert.deepEqual(results[0]?.findings, [`[${id}] src/b.ts sees none — Instead: ${engineGuardrail().instead}`]);
  } finally {
    if (saved === undefined) delete process.env.DECLARED_A;
    else process.env.DECLARED_A = saved;
  }
});
