import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_ENV, ALLOWED_ENV_PREFIXES, DENIED_ENV, KILL_GRACE_MS, childEnv, mapConcurrent, run } from '../../src/base/process.mjs';

const PRINT_ENV = 'process.stdout.write(JSON.stringify(Object.keys(process.env)))';
const PRINT_ARGS = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
const ALLOWED_UPPER = new Set(ALLOWED_ENV.map((k) => k.toUpperCase()));
const PINNED_NAMES = ['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA', 'VIRTUAL_ENV', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONUTF8', 'CI', 'PNPM_HOME', 'COREPACK_HOME', 'npm_config_cache', 'npm_config_store_dir'];
const PINNED_PREFIXES = ['UV_', 'RUFF_', 'PIPX_'];
const PINNED_DENIED_SOURCE = '(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_API_KEY|_KEY$)|^(?:GITHUB_|GH_|ACTIONS_|SQ2_|NODE_OPTIONS$)';
const PINNED_DENIED = new RegExp(PINNED_DENIED_SOURCE, 'i');
const PINNED_UPPER = new Set(PINNED_NAMES.map((k) => k.toUpperCase()));

/**
 * The environment contract written out: allowed exact names and prefixes of the caller, plus extra,
 * never a denied name; names compared without case.
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string | undefined>} extra
 * @returns {Record<string, string>}
 */
function contract(env, extra) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries({ ...env, ...extra })) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    const allowed = PINNED_UPPER.has(upper) || PINNED_PREFIXES.some((p) => upper.startsWith(p)) || Object.hasOwn(extra, k);
    if (allowed && !PINNED_DENIED.test(upper)) out[k] = v;
  }
  return out;
}

/** @param {string} name @param {Record<string, unknown>} extra */
const admitted = (name, extra) => {
  const upper = name.toUpperCase();
  return ALLOWED_UPPER.has(upper) || ALLOWED_ENV_PREFIXES.some((p) => upper.startsWith(p)) || Object.hasOwn(extra, name);
};

test('ALLOWED_ENV is frozen and holds the workspace tool names', () => {
  assert.ok(Object.isFrozen(ALLOWED_ENV));
  for (const name of ['PATH', 'HOME', 'PNPM_HOME', 'COREPACK_HOME', 'npm_config_cache', 'npm_config_store_dir']) assert.ok(ALLOWED_ENV.includes(name), name);
  for (const name of ['GITHUB_TOKEN', 'NODE_OPTIONS', 'SQ2_LLM_KEY', 'ACTIONS_RUNTIME_TOKEN']) assert.ok(!ALLOWED_ENV.includes(name), name);
});

test('the contract is pinned: exact names, prefixes and the deny pattern', () => {
  assert.deepEqual([...ALLOWED_ENV], PINNED_NAMES);
  assert.deepEqual([...ALLOWED_ENV_PREFIXES], PINNED_PREFIXES);
  assert.ok(Object.isFrozen(ALLOWED_ENV_PREFIXES));
  assert.equal(DENIED_ENV.source, PINNED_DENIED_SOURCE);
  assert.equal(DENIED_ENV.flags, 'i');
});

test('childEnv keeps only allow-listed names, then adds extra', () => {
  assert.deepEqual(childEnv({ PATH: '/bin', GITHUB_TOKEN: 't', NODE_OPTIONS: '--require x', HOME: undefined }, { SQUARE2_X: '1', GONE: undefined }), { PATH: '/bin', SQUARE2_X: '1' });
});

test('childEnv: prefixes pass, the deny pattern applies to prefixes and extras', () => {
  assert.deepEqual(childEnv({ UV_CACHE_DIR: '/c' }), { UV_CACHE_DIR: '/c' });
  assert.deepEqual(childEnv({ UV_PUBLISH_TOKEN: 't' }), {});
  assert.deepEqual(childEnv({}, { GITHUB_TOKEN: 't' }), {});
  assert.deepEqual(childEnv({}, { MY_SETTING: 'x' }), { MY_SETTING: 'x' });
  assert.deepEqual(childEnv({ PNPM_HOME: '/p', npm_config_cache: '/n' }), { PNPM_HOME: '/p', npm_config_cache: '/n' });
});

const tokenName = fc.oneof(
  fc.constantFrom('GITHUB_TOKEN', 'GH_TOKEN', 'NODE_OPTIONS', 'ACTIONS_RUNTIME_TOKEN', 'SQ2_LLM_KEY', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'GIT_DIR', 'LD_PRELOAD', 'UV_INDEX_URL', 'UV_CACHE_DIR', 'UV_PUBLISH_TOKEN', 'RUFF_CACHE_DIR', 'PIPX_HOME', 'RUFF_API_KEY', 'MY_SETTING', 'path', 'Home'),
  fc.stringMatching(/^(?:UV|RUFF|PIPX)_[A-Z]{1,6}$/),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_KEY`),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_SECRET`),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_TOKEN`),
  fc.constantFrom(...ALLOWED_ENV),
);

const value = fc.stringMatching(/^[a-z0-9]{0,8}$/);
const maybeValue = fc.option(value, { nil: undefined });

test('P13: childEnv admits only allowed, prefixed or extra names, never a denied one, and equals the pinned contract', () => {
  fc.assert(
    fc.property(fc.dictionary(tokenName, maybeValue, { maxKeys: 10 }), fc.dictionary(tokenName, maybeValue, { maxKeys: 4 }), (env, extra) => {
      const out = childEnv(env, extra);
      for (const name of Object.keys(out)) {
        assert.ok(admitted(name, extra), `${name} was admitted`);
        assert.doesNotMatch(name, DENIED_ENV);
      }
      assert.deepEqual(out, contract(env, extra));
    }),
    { numRuns: 2000 },
  );
});

const unprefixedName = fc.oneof(
  fc.constantFrom('GITHUB_TOKEN', 'GH_TOKEN', 'NODE_OPTIONS', 'ACTIONS_RUNTIME_TOKEN', 'SQ2_LLM_KEY', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'GIT_DIR', 'LD_PRELOAD'),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_KEY`),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_SECRET`),
  fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/).map((s) => `${s}_TOKEN`),
  fc.constantFrom(...ALLOWED_ENV),
).filter((name) => !ALLOWED_ENV_PREFIXES.some((p) => name.toUpperCase().startsWith(p)));

test('P13: a started program sees only allow-listed names and extraEnv', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(unprefixedName, fc.stringMatching(/^[a-z0-9]{0,8}$/), { maxKeys: 8 }),
      fc.dictionary(fc.stringMatching(/^SQUARE2_[A-Z]{1,4}$/).filter((name) => !DENIED_ENV.test(name)), fc.stringMatching(/^[a-z0-9]{0,8}$/), { maxKeys: 2 }),
      async (vars, extraEnv) => {
        const saved = { ...process.env };
        try {
          for (const k of Object.keys(process.env)) if (ALLOWED_ENV_PREFIXES.some((p) => k.toUpperCase().startsWith(p))) delete process.env[k];
          for (const [k, v] of Object.entries(vars)) if (k !== 'PATH') process.env[k] = v;
          const res = await run([process.execPath, '-e', PRINT_ENV], { cwd: process.cwd(), extraEnv });
          assert.equal(res.code, 0, res.stderr);
          const names = /** @type {string[]} */ (JSON.parse(res.stdout));
          for (const name of names) {
            assert.ok(ALLOWED_UPPER.has(name.toUpperCase()) || Object.hasOwn(extraEnv, name), `${name} reached the child`);
          }
          for (const name of Object.keys(extraEnv)) assert.ok(names.includes(name), `${name} of extraEnv is missing`);
        } finally {
          for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
          Object.assign(process.env, saved);
        }
      },
    ),
    { numRuns: 25 },
  );
});

test('P13: a started program sees only allowed, prefixed or extra names, never a denied one', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(tokenName, value, { maxKeys: 8 }),
      fc.dictionary(fc.oneof(tokenName, fc.stringMatching(/^SQUARE2_[A-Z]{1,4}$/)), value, { maxKeys: 3 }),
      async (vars, extraEnv) => {
        const saved = { ...process.env };
        try {
          for (const [k, v] of Object.entries(vars)) if (k.toUpperCase() !== 'PATH') process.env[k] = v;
          const res = await run([process.execPath, '-e', PRINT_ENV], { cwd: process.cwd(), extraEnv });
          assert.equal(res.code, 0, res.stderr);
          const names = /** @type {string[]} */ (JSON.parse(res.stdout));
          for (const name of names) {
            assert.ok(admitted(name, extraEnv), `${name} reached the child`);
            assert.doesNotMatch(name, DENIED_ENV, `${name} reached the child`);
          }
          for (const name of Object.keys(extraEnv)) {
            if (!DENIED_ENV.test(name)) assert.ok(names.includes(name), `${name} of extraEnv is missing`);
          }
        } finally {
          for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
          Object.assign(process.env, saved);
        }
      },
    ),
    { numRuns: 25 },
  );
});

test('an argument with shell characters arrives unchanged', async () => {
  const args = ['$(touch /tmp/x)', '`id`', 'a; rm -rf /', '"quoted" \'single\'', '| cat', '* ?', '$HOME', '&& echo', '\\', '', '>out', 'é\ttab\nline'];
  const res = await run([process.execPath, '-e', PRINT_ARGS, '--', ...args], { cwd: process.cwd() });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), args);
});

test('input reaches standard input; the exit code and stderr come back', async () => {
  const res = await run([process.execPath, '-e', 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{process.stderr.write(s.toUpperCase());process.exit(3)})'], { cwd: process.cwd(), input: 'abc' });
  assert.deepEqual(res, { code: 3, signal: null, stdout: '', stderr: 'ABC' });
});

test('a timeout gives a result with a signal', { timeout: 15_000 }, async () => {
  const res = await run([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], { cwd: process.cwd(), timeoutMs: 200 });
  assert.equal(res.code, null);
  assert.equal(typeof res.signal, 'string');
  assert.ok(res.signal);
});

test('a program that ignores SIGTERM still ends at the time limit', { timeout: 15_000 }, async () => {
  const started = performance.now();
  const res = await run([process.execPath, '-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { cwd: process.cwd(), timeoutMs: 1000 });
  assert.ok(res.stdout.includes('ready'), 'the handler was not in place before the limit');
  assert.equal(res.code, null);
  assert.equal(res.signal, 'SIGKILL');
  assert.ok(performance.now() - started < 10_000, 'the program ran on after the limit');
});

test('a missing program rejects with ENOENT', async () => {
  await assert.rejects(run(['square2-no-such-program-xyz'], { cwd: process.cwd() }), (/** @type {any} */ err) => err.code === 'ENOENT');
});

test('mapConcurrent keeps input order and the limit', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapConcurrent([5, 1, 4, 2, 3], async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n * 3));
    inFlight--;
    return n * 10;
  }, 2);
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapConcurrent([], async () => 1), []);
});

test('timedOut: a program stopped by the time limit', { timeout: 15_000 }, async () => {
  const res = await run([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], { cwd: process.cwd(), timeoutMs: 200 });
  assert.equal(res.timedOut, true);
  assert.equal(res.code, null);
});

test('timedOut: a program that catches SIGTERM and exits 0 after the limit is still a stop by the limit, never code 0', { timeout: 15_000 }, async () => {
  const res = await run([process.execPath, '-e', "process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000)"], { cwd: process.cwd(), timeoutMs: 1000 });
  assert.ok(res.stdout.includes('ready'), 'the handler was not in place before the limit');
  assert.equal(res.code, null);
  assert.equal(res.signal, 'SIGTERM');
  assert.equal(res.timedOut, true);
});

test('timedOut: a program that ends in time, and one that kills itself with another signal, did not time out', { timeout: 15_000 }, async () => {
  const ok = await run([process.execPath, '-e', 'process.exit(4)'], { cwd: process.cwd(), timeoutMs: 30_000 });
  assert.equal(ok.code, 4);
  assert.equal(ok.timedOut ?? false, false);
  assert.equal(Object.hasOwn(ok, 'timedOut'), false);
  const killed = await run([process.execPath, '-e', "process.kill(process.pid, 'SIGKILL')"], { cwd: process.cwd(), timeoutMs: 30_000 });
  assert.equal(killed.code, null);
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.timedOut ?? false, false);
});

test('a timeoutMs that is no positive finite number rejects with a RangeError before anything starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-limit-'));
  const marker = join(dir, 'started');
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, /** @type {any} */ ('100')]) {
    await assert.rejects(run([process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], { cwd: process.cwd(), timeoutMs }), RangeError, String(timeoutMs));
  }
  assert.equal(existsSync(marker), false, 'a program started');
  rmSync(dir, { recursive: true, force: true });
});

test('a program that catches SIGTERM and exits 3 after the limit is reported as stopped by SIGTERM', { timeout: 15_000 }, async () => {
  const res = await run([process.execPath, '-e', "process.on('SIGTERM', () => process.exit(3)); console.log('ready'); setInterval(() => {}, 1000)"], { cwd: process.cwd(), timeoutMs: 1000 });
  assert.ok(res.stdout.includes('ready'), 'the handler was not in place before the limit');
  assert.deepEqual({ code: res.code, signal: res.signal, timedOut: res.timedOut }, { code: null, signal: 'SIGTERM', timedOut: true });
});

test('at the limit run returns within about a second, also when a child of the program still holds the output pipes', { timeout: 15_000 }, async () => {
  const holder = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000)";
  const started = performance.now();
  const res = await run([process.execPath, '-e', holder], { cwd: process.cwd(), timeoutMs: 1000 });
  assert.ok(res.stdout.includes('ready'), 'the handler was not in place before the limit');
  const took = performance.now() - started;
  assert.equal(res.timedOut, true);
  assert.equal(res.code, null);
  assert.ok(took < 1000 + KILL_GRACE_MS + 1500, `run took ${took} ms`);
  const ignoring = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)";
  const t0 = performance.now();
  const hard = await run([process.execPath, '-e', ignoring], { cwd: process.cwd(), timeoutMs: 1000 });
  assert.ok(hard.stdout.includes('ready'), 'the handler was not in place before the limit');
  assert.equal(hard.signal, 'SIGKILL');
  assert.ok(performance.now() - t0 < 1000 + KILL_GRACE_MS + 1500, 'run waited for the child that holds the pipes');
});

test('a program that ended in time while its child holds the pipes is no stop by the limit, and run returns at the limit', { timeout: 15_000 }, async () => {
  const leaver = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: false }).unref(); process.stdout.write('done'); process.exit(5)";
  const started = performance.now();
  const res = await run([process.execPath, '-e', leaver], { cwd: process.cwd(), timeoutMs: 400 });
  assert.ok(performance.now() - started < 400 + 1500);
  assert.deepEqual({ code: res.code, timedOut: res.timedOut ?? false, stdout: res.stdout }, { code: 5, timedOut: false, stdout: 'done' });
});

test('a timeoutMs above the largest timer value rejects with a RangeError before anything starts', { timeout: 15_000 }, async () => {
  await assert.rejects(run([process.execPath, '-e', ''], { cwd: process.cwd(), timeoutMs: 3_000_000_000 }), RangeError);
  await assert.rejects(run([process.execPath, '-e', ''], { cwd: process.cwd(), timeoutMs: 2_147_483_648 }), RangeError);
  const ok = await run([process.execPath, '-e', 'process.exit(0)'], { cwd: process.cwd(), timeoutMs: 2_147_483_647 });
  assert.deepEqual({ code: ok.code, timedOut: ok.timedOut ?? false }, { code: 0, timedOut: false });
});
