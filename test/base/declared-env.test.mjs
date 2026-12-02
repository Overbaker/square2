import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv, run, withEnv } from '../../src/base/process.mjs';

const CALLER = { PATH: '/bin', DECLARED_COUNT: '4', UNDECLARED_COUNT: '9', NPM_TOKEN: 'secret-value', GITHUB_TOKEN: 'secret-value' };

test('childEnv: a declared name passes by its exact name, an undeclared one does not, a denied one never', () => {
  const env = childEnv(CALLER, {}, ['DECLARED_COUNT', 'NPM_TOKEN', 'GITHUB_TOKEN', 'declared_count', 'ABSENT_NAME']);
  assert.deepEqual(env, { PATH: '/bin', DECLARED_COUNT: '4' });
  assert.deepEqual(childEnv(CALLER), { PATH: '/bin' }, 'without declared names only the allow-list passes');
  assert.deepEqual(childEnv(CALLER, { EXTRA: 'x' }, ['DECLARED_COUNT']), { PATH: '/bin', DECLARED_COUNT: '4', EXTRA: 'x' });
});

test('withEnv: the names reach the program that run starts, also with an extra variable of the caller', async () => {
  const keys = ['DECLARED_COUNT', 'UNDECLARED_COUNT', 'NPM_TOKEN', 'SQUARE2_ROOT'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { DECLARED_COUNT: '4', UNDECLARED_COUNT: '9', NPM_TOKEN: 'secret-value' });
  try {
    const declared = withEnv(run, ['DECLARED_COUNT', 'NPM_TOKEN']);
    const r = await declared([process.execPath, '-e', 'console.log(JSON.stringify(process.env))'], { cwd: '.', extraEnv: { SQUARE2_ROOT: '/r' } });
    const seen = JSON.parse(r.stdout);
    assert.equal(seen.DECLARED_COUNT, '4');
    assert.equal(seen.SQUARE2_ROOT, '/r');
    assert.equal(seen.UNDECLARED_COUNT, undefined);
    assert.equal(seen.NPM_TOKEN, undefined);
    assert.equal(withEnv(run, []), run);
    assert.equal(withEnv(run, undefined), run);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('childEnv: declared names match by exact case, in both directions', () => {
  assert.deepEqual(childEnv({ DECLARED_COUNT: '4' }, {}, ['declared_count']), {});
  assert.deepEqual(childEnv({ declared_count: '4' }, {}, ['DECLARED_COUNT']), {});
  assert.deepEqual(childEnv({ declared_count: '4' }, {}, ['declared_count']), { declared_count: '4' });
});

test('withEnv: wrapped twice it merges the names, and the caller keeps its own arrays', async () => {
  /** @type {Array<readonly string[] | undefined>} */
  const seen = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (_argv, opts) => { seen.push(opts.passEnv); return { code: 0, signal: null, stdout: '', stderr: '' }; };
  const names = ['A_ONE'];
  const twice = withEnv(withEnv(inner, names), ['B_TWO']);
  const given = ['C_THREE'];
  await twice(['x'], { cwd: '.', passEnv: given });
  assert.deepEqual(seen, [['C_THREE', 'B_TWO', 'A_ONE']]);
  assert.deepEqual(given, ['C_THREE']);
  assert.deepEqual(names, ['A_ONE']);
});

test('run: a whole environment together with declared names is a RangeError, before anything starts', async () => {
  await assert.rejects(run([process.execPath, '-e', ''], { cwd: '.', env: { PATH: '/bin' }, passEnv: ['A_ONE'] }), RangeError);
  const r = await run([process.execPath, '-e', 'console.log(process.env.ONLY ?? "")'], { cwd: '.', env: { PATH: process.env.PATH ?? '', ONLY: 'yes' }, passEnv: [] });
  assert.equal(r.stdout.trim(), 'yes');
});

test('run: the RangeError of env together with declared names comes before any start', async () => {
  const missing = run(['square2-no-such-program-for-this-test'], { cwd: '.', env: { PATH: '/nowhere' }, passEnv: ['A_ONE'] });
  await assert.rejects(missing, (err) => err instanceof RangeError && /** @type {any} */ (err).code !== 'ENOENT');
  const dir = mkdtempSync(join(tmpdir(), 'square2-env-marker-'));
  try {
    const marker = join(dir, 'started');
    await assert.rejects(run([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "")', marker], { cwd: dir, env: { PATH: process.env.PATH ?? '' }, passEnv: ['A_ONE'] }), RangeError);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.equal(existsSync(marker), false, 'no program started');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withEnv: a name that is already passed is not added again, as when the pipeline and prepareRegistries both wrap', async () => {
  /** @type {Array<readonly string[] | undefined>} */
  const seen = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (_argv, opts) => { seen.push(opts.passEnv); return { code: 0, signal: null, stdout: '', stderr: '' }; };
  await withEnv(withEnv(inner, ['A_ONE']), ['A_ONE', 'B_TWO'])(['x'], { cwd: '.' });
  assert.deepEqual(seen, [['A_ONE', 'B_TWO']]);
});
