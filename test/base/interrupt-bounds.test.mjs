import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_CLEANUP_ROUNDS } from '../../src/base/process.mjs';

const PROCESS = pathToFileURL(new URL('../../src/base/process.mjs', import.meta.url).pathname).href;

/** @param {() => boolean} ready */
async function until(ready) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Run `body` in a child process that writes the file `ready` and then waits; send SIGINT; the child
 * must end by SIGINT within five seconds (it is killed after that, and the test fails).
 * @param {string} body module code that uses onInterrupt; `dir` is the directory of the test
 * @returns {Promise<{ ended: { code: number | null, signal: NodeJS.Signals | null } | 'hung', dir: string, files: (name: string) => boolean }>}
 */
async function interrupt(body) {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-bounds-'));
  const script = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onInterrupt } from ${JSON.stringify(PROCESS)};
const dir = ${JSON.stringify(dir)};
${body}
writeFileSync(join(dir, 'ready'), '');
setInterval(() => {}, 1000);
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const exited = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  try {
    await until(() => existsSync(join(dir, 'ready')));
    child.kill('SIGINT');
    const ended = await Promise.race([exited, new Promise((resolve) => { setTimeout(() => resolve('hung'), 5000); })]);
    const result = { ended: /** @type {any} */ (ended), dir, files: (/** @type {string} */ name) => existsSync(join(dir, name)) };
    return result;
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

test('onInterrupt: a cleanup that awaits finish() of another guard does not hang; the process ends by the signal', { timeout: 30_000 }, async () => {
  const r = await interrupt(`
const other = onInterrupt(() => writeFileSync(join(dir, 'other-done'), ''));
onInterrupt(async () => {
  await other.finish();
  writeFileSync(join(dir, 'first-done'), '');
});
`);
  try {
    assert.deepEqual(r.ended, { code: null, signal: 'SIGINT' });
    assert.ok(r.files('other-done') && r.files('first-done'));
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('onInterrupt: a cleanup that adds a guard every time cannot hold the process: it ends by the signal after the bounded rounds', { timeout: 30_000 }, async () => {
  const r = await interrupt(`
let rounds = 0;
const add = () => {
  rounds++;
  writeFileSync(join(dir, 'rounds'), String(rounds));
  onInterrupt(add);
};
onInterrupt(add);
`);
  try {
    assert.deepEqual(r.ended, { code: null, signal: 'SIGINT' });
    assert.equal(readFileSync(join(r.dir, 'rounds'), 'utf8'), String(MAX_CLEANUP_ROUNDS), 'the cleanups ran in the bounded number of rounds');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});
