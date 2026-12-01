import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { KILL_GRACE_MS } from '../../src/base/process.mjs';
import { RunError, spawnCodex } from '../../src/review/run.mjs';

test('a model program that ignores the first signal ends at the time limit and counts as a failed attempt', async () => {
  const t0 = Date.now();
  const r = await spawnCodex(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000); process.stdout.write('started')"], { cwd: tmpdir(), env: {}, input: 'prompt', timeoutMs: 200 });
  const took = Date.now() - t0;
  assert.equal(r.code, 1);
  assert.ok(took < 200 + KILL_GRACE_MS + 2000, `took ${took} ms`);
});

test('the model program gets exactly the given environment and the prompt on standard input; a missing program is a RunError', async () => {
  const r = await spawnCodex(process.execPath, ['-e', "let s = ''; process.stdin.on('data', (d) => { s += d; }); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ env: process.env, s })));"], { cwd: tmpdir(), env: { SQ2_AZURE_OPENAI_API_KEY: 'k', HOME: '/nowhere' }, input: 'the prompt', timeoutMs: 10_000 });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { env: { SQ2_AZURE_OPENAI_API_KEY: 'k', HOME: '/nowhere' }, s: 'the prompt' });
  await assert.rejects(spawnCodex('/nonexistent/square2-codex', [], { cwd: tmpdir(), env: {}, input: '', timeoutMs: 10_000 }), (e) => e instanceof RunError && /: not found$/.test(e.message));
});
