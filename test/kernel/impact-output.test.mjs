import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SECRET_LINE, runSelected } from '../../src/kernel/impact.mjs';

/** @returns {import('../../src/kernel/impact.mjs').Selection} */
function selection() {
  return {
    root: '/repo/root',
    all: false,
    reasons: [],
    paths: ['a/b'],
    journeys: [{ id: 'j-a', file: 'journeys/j-a.md', status: 'active', hermetic: ['a'], reasons: ['a/b matches covers a/**'] }],
    commands: [{ command: 'pnpm run a', argv: ['pnpm', 'run', 'a'], journeys: ['j-a'] }],
  };
}

/**
 * @param {string} stdout
 * @returns {Promise<string[]>} the notice lines before the result line
 */
async function noticesFor(stdout) {
  /** @type {string[]} */
  const notices = [];
  await runSelected(selection(), { run: async () => ({ code: 1, signal: null, stdout, stderr: '' }), notice: (l) => notices.push(l) });
  return notices.slice(0, -1);
}

test('a line of a failed command that looks like a secret is not shown', async () => {
  const secret = `token ${'ghp_'}abcdefghijklmnopqrstuvwxyz0123456789`;
  assert.deepEqual(await noticesFor(`before\n${secret}\nafter\n`), ['  before', `  ${SECRET_LINE}`, '  after']);
});

test('direction characters of a failed command are escaped like control characters', async () => {
  const [line = ''] = await noticesFor('left \u202e right \u2066 x \u2069 y\u0007\n');
  assert.ok(!/[\u202a-\u202e\u2066-\u2069\u0000-\u001f]/.test(line), line);
  assert.equal(line, '  left \\u202e right \\u2066 x \\u2069 y\\u0007');
});

test('the cut of a long line never splits a surrogate pair', async () => {
  for (const pad of [398, 399, 400]) {
    const [line = ''] = await noticesFor(`${'x'.repeat(pad)}${'\u{1F600}'.repeat(5)}\n`);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(line), `pad ${pad}`);
    assert.ok(line.endsWith('...'));
  }
});

test('the root is replaced only as a whole path or before a slash', async () => {
  const [line = ''] = await noticesFor('/repo/rootling/x and /repo/root/y and "/repo/root" and /repo/root\n');
  assert.equal(line, '  /repo/rootling/x and ./y and "." and .');
});
