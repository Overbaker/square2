import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as worktree from '../../src/base/git/worktree.mjs';

const PROCESS = pathToFileURL(new URL('../../src/base/process.mjs', import.meta.url).pathname).href;

/**
 * @param {number} pid
 * @returns {boolean}
 */
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`no process id: ${String(pid)}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {() => boolean} ready
 */
async function until(ready) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A program that registers onInterrupt with a slow cleanup, starts a long program through run and
 * then tries to start a second one once the first signal is taken.
 * @param {string} dir
 */
function worker(dir) {
  const script = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onInterrupt, run } from ${JSON.stringify(PROCESS)};
const dir = ${JSON.stringify(dir)};
const guard = onInterrupt(async () => {
  writeFileSync(join(dir, 'cleanup-started'), '');
  await run(['node', '-e', 'setTimeout(() => {}, 300)'], { cwd: dir });
  writeFileSync(join(dir, 'cleanup-done'), guard.signal ?? 'none');
});
run(['node', '-e', 'require("node:fs").writeFileSync(require("node:path").join(process.argv[1], String(process.pid)), ""); setTimeout(() => {}, 60000)', join(dir, 'programs')], { cwd: dir }).then(() => {
  run(['node', '-e', 'require("node:fs").writeFileSync(process.argv[1], "")', join(dir, 'late-program')], { cwd: dir }).then(() => writeFileSync(join(dir, 'late-settled'), ''));
});
`;
  mkdirSync(join(dir, 'programs'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  return { child, ended };
}

/**
 * @param {string} dir
 * @returns {number[]} the process ids recorded as empty files named by the id; a name that is no
 * positive whole number is an error
 */
function recorded(dir) {
  return readdirSync(dir).map((name) => {
    if (!/^[1-9][0-9]*$/.test(name)) throw new Error(`no process id: ${JSON.stringify(name)}`);
    return Number(name);
  });
}

/** Let the event loop run two turns, in which a waiting signal is delivered. */
function turns() {
  return new Promise((resolve) => { setImmediate(() => setImmediate(() => setImmediate(resolve))); });
}

for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  test(`onInterrupt: ${signal} stops the started programs, runs the cleanup, starts no other program and ends the process by ${signal}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
    try {
      const { child, ended } = worker(dir);
      await until(() => readdirSync(join(dir, 'programs')).length > 0);
      const [program] = recorded(join(dir, 'programs'));
      child.kill(signal);
      assert.deepEqual(await ended, { code: null, signal });
      assert.equal(readFileSync(join(dir, 'cleanup-done'), 'utf8'), signal, 'the cleanup ran to its end, and it could start a program');
      await until(() => !alive(/** @type {number} */ (program)));
      assert.equal(existsSync(join(dir, 'late-program')), false, 'no program starts outside the cleanup after the signal');
      assert.equal(existsSync(join(dir, 'late-settled')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('onInterrupt: a second signal while the cleanup runs is ignored, and the process ends by the first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
  try {
    const { child, ended } = worker(dir);
    await until(() => readdirSync(join(dir, 'programs')).length > 0);
    child.kill('SIGINT');
    await until(() => existsSync(join(dir, 'cleanup-started')));
    child.kill('SIGTERM');
    assert.deepEqual(await ended, { code: null, signal: 'SIGINT' });
    assert.equal(readFileSync(join(dir, 'cleanup-done'), 'utf8'), 'SIGINT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onInterrupt: the guard removes its listeners when the work ends, after the event loop had a turn', async () => {
  const { onInterrupt } = await import(PROCESS);
  const before = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
  const guard = onInterrupt(() => {});
  assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s)), before.map((n) => n + 1));
  guard();
  await turns();
  assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s)), before);
  assert.equal(guard.signal, null);
});

test('the worktree module has no isOsError of its own: the one of process.mjs is the one', () => {
  assert.equal('isOsError' in worktree, false);
});

test('onInterrupt: with two guards at once both cleanups end, the newest first, before the process ends; a removed guard runs no cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
  try {
    const script = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onInterrupt, run } from ${JSON.stringify(PROCESS)};
const dir = ${JSON.stringify(dir)};
const slow = (name) => async () => {
  await run(['node', '-e', 'setTimeout(() => {}, 300)'], { cwd: dir });
  appendFileSync(join(dir, 'order'), name + '\\n');
};
onInterrupt(slow('older'));
onInterrupt(slow('newer'));
const gone = onInterrupt(slow('removed'));
gone();
writeFileSync(join(dir, 'ready'), String(process.listenerCount('SIGTERM')));
setTimeout(() => {}, 60000);
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
    await until(() => existsSync(join(dir, 'ready')));
    assert.equal(readFileSync(join(dir, 'ready'), 'utf8'), '1', 'one listener serves every guard');
    child.kill('SIGTERM');
    assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
    assert.equal(readFileSync(join(dir, 'order'), 'utf8'), 'newer\nolder\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onInterrupt: removing the last guard removes only its own listeners, after the event loop had a turn', async () => {
  const { onInterrupt } = await import(PROCESS);
  const other = () => {};
  process.on('SIGHUP', other);
  try {
    const before = process.listenerCount('SIGHUP');
    const a = onInterrupt(() => {});
    const b = onInterrupt(() => {});
    assert.equal(process.listenerCount('SIGHUP'), before + 1);
    a();
    await turns();
    assert.equal(process.listenerCount('SIGHUP'), before + 1);
    b();
    await turns();
    assert.equal(process.listenerCount('SIGHUP'), before);
    assert.ok(process.listeners('SIGHUP').includes(other));
  } finally {
    process.off('SIGHUP', other);
  }
});

const WORKTREE = pathToFileURL(new URL('../../src/base/git/worktree.mjs', import.meta.url).pathname).href;

/**
 * Run a module script in a child process.
 * @param {string} script
 * @param {Record<string, string>} [env]
 * @returns {{ child: import('node:child_process').ChildProcess, ended: Promise<{ code: number | null, signal: NodeJS.Signals | null }> }}
 */
function moduleChild(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', env: { ...process.env, ...env } });
  return { child, ended: new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); }) };
}

test('onInterrupt: a signal that comes while synchronous work runs under a guard is not lost when the guard goes in the same turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
  try {
    const { ended } = moduleChild(`
import { writeFileSync } from 'node:fs';
import { onInterrupt } from ${JSON.stringify(PROCESS)};
const guard = onInterrupt(() => {});
process.kill(process.pid, 'SIGTERM');
let x = 0;
for (let i = 0; i < 1e6; i++) x += i;
await guard.finish();
writeFileSync(${JSON.stringify(join(dir, 'finished'))}, String(x));
`);
    assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
    assert.ok(existsSync(join(dir, 'finished')), 'the work finished, then the process ended by the signal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the worktree helper: a signal after worktree add ended and before the body runs stops the body before its first write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
  try {
    const repo = join(dir, 'repo');
    const tmp = join(dir, 'tmp');
    const bin = join(dir, 'bin');
    for (const d of [repo, tmp, bin]) mkdirSync(d);
    const git = (/** @type {string[]} */ args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'a']);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in\n  *" worktree "*"add "*)\n    '${realGit}' "$@"\n    code=$?\n    kill -TERM $PPID\n    exit $code\n    ;;\nesac\nexec '${realGit}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const ran = join(dir, 'body-ran');
    const { ended } = moduleChild(`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTemporaryWorktree } from ${JSON.stringify(WORKTREE)};
await withTemporaryWorktree(${JSON.stringify(repo)}, 'HEAD', async (tree) => {
  writeFileSync(${JSON.stringify(ran)}, '');
  writeFileSync(join(tree, 'written-by-the-body'), '');
});
`, { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` });
    assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
    assert.equal(existsSync(ran), false, 'the body did not start after the signal');
    assert.deepEqual(readdirSync(tmp), [], 'no temporary directory is left');
    assert.equal(git(['worktree', 'list']).stdout.trim().split('\n').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onInterrupt: a started program whose child holds its pipe is stopped at once, and a cleanup that waits for its call does not wait for the time limit', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-interrupt-'));
  const grandchild = join(dir, 'grandchildren');
  mkdirSync(grandchild);
  try {
    const { child, ended } = moduleChild(`
import { writeFileSync } from 'node:fs';
import { onInterrupt, run } from ${JSON.stringify(PROCESS)};
const script = 'const c = require("node:child_process").spawn("sleep", ["30"], { stdio: "inherit" }); require("node:fs").writeFileSync(require("node:path").join(process.argv[1], String(c.pid)), ""); setTimeout(() => {}, 60000)';
const pending = run(['node', '-e', script, ${JSON.stringify(grandchild)}], { cwd: ${JSON.stringify(dir)}, timeoutMs: 120000 });
onInterrupt(async () => {
  await pending.catch(() => {});
  writeFileSync(${JSON.stringify(join(dir, 'cleanup-done'))}, '');
});
await pending;
`);
    await until(() => readdirSync(grandchild).length > 0);
    child.kill('SIGTERM');
    assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
    assert.ok(existsSync(join(dir, 'cleanup-done')));
  } finally {
    for (const pid of existsSync(grandchild) ? recorded(grandchild) : []) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
