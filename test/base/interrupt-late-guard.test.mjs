import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PROCESS = pathToFileURL(new URL('../../src/base/process.mjs', import.meta.url).pathname).href;

/** @param {() => boolean} ready */
async function until(ready) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('onInterrupt: guards added after the signal (by a cleanup, and by work whose program the signal stopped) are cleaned up before the process ends by the signal', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-late-guard-'));
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp);
  try {
    const script = `
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onInterrupt, run } from ${JSON.stringify(PROCESS)};
const dir = ${JSON.stringify(dir)};
onInterrupt(async () => {
  onInterrupt(() => writeFileSync(join(dir, 'inner-done'), ''));
  await new Promise((resolve) => setTimeout(resolve, 150));
  writeFileSync(join(dir, 'slow-done'), '');
});
run(['node', '-e', 'require("node:fs").writeFileSync(process.argv[1], ""); setTimeout(() => {}, 60000)', join(dir, 'started')], { cwd: dir, timeoutMs: 120000 }).then(() => {
  const late = mkdtempSync(join(tmpdir(), 'square2-late-'));
  onInterrupt(() => rmSync(late, { recursive: true, force: true }));
});
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', env: { ...process.env, TMPDIR: tmp } });
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
    await until(() => existsSync(join(dir, 'started')));
    child.kill('SIGINT');
    assert.deepEqual(await ended, { code: null, signal: 'SIGINT' });
    assert.ok(existsSync(join(dir, 'slow-done')), 'the first cleanup ran to its end');
    assert.ok(existsSync(join(dir, 'inner-done')), 'the guard added by a cleanup was cleaned up');
    assert.deepEqual(readdirSync(tmp), [], 'the guard added by the work after its program was stopped was cleaned up');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
