import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { start } from '../../src/checks/engine-util.mjs';

/**
 * @param {RegExp} message
 * @returns {(err: unknown) => boolean}
 */
const failed = (message) => (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && message.test(err.message);

/**
 * @param {number} waitMs
 * @param {import('../../src/base/process.mjs').RunResult} result
 * @returns {import('../../src/base/process.mjs').Run}
 */
const after = (waitMs, result) => () => new Promise((done) => setTimeout(() => done(result), waitMs));

test('start: a program that waited longer than the limit and then died from another signal is no time-limit failure', async () => {
  const run = after(80, { code: null, signal: 'SIGSEGV', stdout: '', stderr: '' });
  await assert.rejects(start(run, ['x'], { cwd: process.cwd(), timeoutMs: 20 }, { label: 'the program' }), failed(/^the program was stopped by SIGSEGV$/));
});

test('start: a result with timedOut is a time-limit failure, however short the wait', async () => {
  const run = after(0, { code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true });
  await assert.rejects(start(run, ['x'], { cwd: process.cwd(), timeoutMs: 60_000 }, { label: 'the program' }), failed(/^the program was stopped by SIGTERM: the time limit of 60 s ran out$/));
  const coded = after(0, { code: 0, signal: null, stdout: '', stderr: '', timedOut: true });
  await assert.rejects(start(coded, ['x'], { cwd: process.cwd(), timeoutMs: 1000 }, { label: 'the program' }), failed(/time limit of 1 s ran out$/));
});

test('start: a program that ends after a long wait for a free place is a normal result', async () => {
  const run = after(60, { code: 3, signal: null, stdout: 'out', stderr: '' });
  assert.deepEqual(await start(run, ['x'], { cwd: process.cwd(), timeoutMs: 10 }), { code: 3, stdout: 'out', stderr: '' });
});
