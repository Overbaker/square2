import { test } from 'node:test';
import assert from 'node:assert/strict';
import { impactLines, runSelected } from '../../src/kernel/impact.mjs';

/**
 * @param {string[]} scripts
 * @returns {import('../../src/kernel/impact.mjs').Selection}
 */
function selection(scripts) {
  return {
    root: '/repo/root',
    all: false,
    reasons: [],
    paths: ['a/b'],
    journeys: scripts.map((s) => ({ id: `j-${s}`, file: `journeys/j-${s}.md`, status: 'active', hermetic: [s], reasons: ['a/b matches covers a/**'] })),
    commands: scripts.map((s) => ({ command: `pnpm run ${s}`, argv: ['pnpm', 'run', s], journeys: [`j-${s}`] })),
  };
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('an error of the code leaves runSelected only after the other commands have ended', async () => {
  let ended = false;
  const typeError = new TypeError('a bug');
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv) => {
    if (argv[2] === 'a') throw typeError;
    await sleep(200);
    ended = true;
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  await assert.rejects(runSelected(selection(['a', 'b']), { run, concurrency: 2 }), (err) => err === typeError);
  assert.equal(ended, true);
  const plain = new Error('plain');
  await assert.rejects(runSelected(selection(['a', 'b']), { run: async (argv) => { if (argv[2] === 'a') throw plain; await sleep(50); return { code: 0, signal: null, stdout: '', stderr: '' }; }, concurrency: 2 }), (err) => err === plain);
});

test('a command that prints more than the output limit fails with a notice that says so', async () => {
  const limit = Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  /** @type {string[]} */
  const notices = [];
  const ran = await runSelected(selection(['a']), { run: async () => { throw limit; }, notice: (l) => notices.push(l) });
  assert.equal(ran.failed, true);
  assert.deepEqual(ran.results.map((r) => [r.status, r.command]), [['FAIL', 'pnpm run a']]);
  assert.ok(notices.some((l) => l.includes('more than the output limit')), notices.join('\n'));
  assert.ok(!notices.some((l) => /cannot start|install/.test(l)), notices.join('\n'));
  assert.match(/** @type {string} */ (notices.at(-1)), /^FAIL pnpm run a \(\d+\.\ds\): j-a$/);
});

test('the seconds are the run time of each program, without the wait for a place', async () => {
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async () => {
    await sleep(1000);
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  const ran = await runSelected(selection(['a', 'b', 'c']), { run, concurrency: 1 });
  assert.equal(ran.results.length, 3);
  for (const r of ran.results) assert.ok(r.seconds >= 0.8 && r.seconds <= 1.6, `${r.command}: ${r.seconds}`);
});

test('a failed command shows the last lines of standard output and of standard error', async () => {
  /** @type {string[]} */
  const notices = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async () => ({ code: 1, signal: null, stdout: 'ok 1 - first\nnot ok 2 - AssertionError: expected 1 to equal 2 in /repo/root/test.mjs\n', stderr: '   \n ELIFECYCLE  Command failed with exit code 1.\n' });
  const ran = await runSelected(selection(['a']), { run, notice: (l) => notices.push(l) });
  assert.equal(ran.failed, true);
  assert.deepEqual(notices.slice(0, -1), ['  ok 1 - first', '  not ok 2 - AssertionError: expected 1 to equal 2 in ./test.mjs', '   ELIFECYCLE  Command failed with exit code 1.']);
  const long = await runSelected(selection(['a']), { run: async () => ({ code: 1, signal: null, stdout: `${'x'.repeat(5000)}\n`, stderr: '' }), notice: (l) => notices.push(l) });
  assert.equal(long.failed, true);
  assert.ok(notices.every((l) => l.length < 1000));
});

test('the JSON line escapes the characters from U+007F to U+009F', () => {
  const s = selection(['a']);
  s.journeys = [{ id: 'odd\u0085id', file: 'journeys/odd\u0085id.md', status: 'active', hermetic: ['a'], reasons: [] }];
  const [line = ''] = impactLines(s, { json: true });
  assert.ok(!/[\u007f-\u009f]/.test(line), line);
  assert.ok(line.includes('odd\\u0085id'));
  assert.equal(JSON.parse(line).journeys[0].id, 'odd\u0085id');
});
