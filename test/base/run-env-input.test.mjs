import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { run } from '../../src/base/process.mjs';

test('run with env: the program sees exactly the given environment, a token-shaped name included, and nothing of this process', async () => {
  process.env.SQUARE2_RUN_ENV_PROBE = 'leaked';
  try {
    const r = await run([process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'], { cwd: tmpdir(), env: { ONLY_THIS: 'one', GITHUB_TOKEN: 'given' } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { ONLY_THIS: 'one', GITHUB_TOKEN: 'given' });
  } finally {
    delete process.env.SQUARE2_RUN_ENV_PROBE;
  }
  const allowed = await run([process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'], { cwd: tmpdir(), extraEnv: { GITHUB_TOKEN: 'given' } });
  assert.equal(JSON.parse(allowed.stdout).GITHUB_TOKEN, undefined, 'without env the allow-list still applies');
});

test('run with input: the program reads the text to its end, and standard input is closed after it', async () => {
  const text = `${'line of input\n'.repeat(50_000)}end`;
  const r = await run([process.execPath, '-e', "let n = 0; let last = ''; process.stdin.on('data', (d) => { n += d.length; last = String(d).slice(-3); }); process.stdin.on('end', () => process.stdout.write(`${n} ${last}`));"], { cwd: tmpdir(), env: {}, input: text });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${Buffer.byteLength(text)} end`);
});
