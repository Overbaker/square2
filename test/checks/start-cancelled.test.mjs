import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { cancelledResult } from '../../src/base/process.mjs';
import { start } from '../../src/checks/engine-util.mjs';

test('start: a cancelled call is its own S2-ENGINE-FAILED, not a stop by a signal, and gives no notice', async () => {
  /** @type {string[]} */
  const notices = [];
  const err = await start(async () => cancelledResult(), ['tool', '--x'], { cwd: '.' }, { label: 'the tool', notice: (l) => { notices.push(l); }, roots: [] }).then(() => null, (e) => e);
  assert.ok(err instanceof ToolError, String(err));
  assert.equal(err.code, 'S2-ENGINE-FAILED');
  assert.equal(err.message, 'the tool was not started: its call was cancelled before a program started');
  assert.doesNotMatch(err.message, /stopped by/);
  assert.deepEqual(notices, []);
});
