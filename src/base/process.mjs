import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';

/** Names of the caller's environment that a started program may see. */
export const ALLOWED_ENV = Object.freeze(['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA', 'VIRTUAL_ENV', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONUTF8', 'CI', 'PNPM_HOME', 'COREPACK_HOME', 'npm_config_cache', 'npm_config_store_dir']);

/** Prefixes of further names that a started program may see. */
export const ALLOWED_ENV_PREFIXES = Object.freeze(['UV_', 'RUFF_', 'PIPX_']);

/** Names that never reach a started program, whatever admits them: tokens, keys, `ACTIONS_*`, `SQ2_*`, `NODE_OPTIONS`. */
export const DENIED_ENV = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_API_KEY|_KEY$)|^(?:GITHUB_|GH_|ACTIONS_|SQ2_|NODE_OPTIONS$)/i;

const ALLOWED = new Set(ALLOWED_ENV.map((k) => k.toUpperCase()));

/**
 * Environment for a started program: an allowlist of the caller's variables
 * (exact names and prefixes, compared without case) plus `extra`; a name that
 * matches DENIED_ENV is dropped from both.
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, string | undefined>} [extra]
 * @returns {Record<string, string>}
 */
export function childEnv(env = process.env, extra = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries({ ...env, ...extra })) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    const allowed = ALLOWED.has(upper) || ALLOWED_ENV_PREFIXES.some((p) => upper.startsWith(p)) || Object.prototype.hasOwnProperty.call(extra, k);
    if (allowed && !DENIED_ENV.test(upper)) out[k] = v;
  }
  return out;
}

/**
 * @param {unknown} err
 * @returns {err is NodeJS.ErrnoException & { code: string, errno: number }} whether it is an error of the operating system: a numeric errno and a text code
 */
export function isOsError(err) {
  return err instanceof Error && typeof (/** @type {any} */ (err).errno) === 'number' && typeof (/** @type {any} */ (err).code) === 'string';
}

/**
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, timedOut?: boolean, cancelled?: boolean }} RunResult
 *   timedOut: true when the time limit passed before the program ended; cancelled: true when no
 *   program was started because `cancelled` of the options held (then code and signal are null and
 *   both outputs empty)
 * @typedef {{ cwd: string, input?: string, timeoutMs?: number, extraEnv?: Record<string, string | undefined>, env?: Record<string, string>, maxBuffer?: number, cancelled?: () => boolean }} RunOptions
 *   input: written to standard input, which is then closed; env: the whole environment of the program, used as given in place of the allow-listed one;
 *   cancelled: asked right before the program would start (by a bounded runner once it has a place):
 *   when it returns true, no program starts and the result says `cancelled: true`
 * @typedef {(argv: string[], opts: RunOptions) => Promise<RunResult>} Run
 */

/** The longest time limit a timer can hold. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** How long a program may outlive the first signal of the time limit before it gets SIGKILL. */
export const KILL_GRACE_MS = 1000;

/** @returns {RunResult} the result of a call whose `cancelled` held: no program was started */
export function cancelledResult() {
  return { code: null, signal: null, stdout: '', stderr: '', cancelled: true };
}

/**
 * Run argv without a shell, with the allow-listed environment. A program that
 * cannot be started rejects with its error (`code: 'ENOENT'` when it is missing);
 * a `timeoutMs` that is no positive number up to MAX_TIMEOUT_MS rejects with a
 * RangeError before anything starts. When the time limit passes while the program runs, it
 * gets SIGTERM and the output pipes are closed on this side; when it still runs
 * KILL_GRACE_MS later it gets SIGKILL, which it cannot ignore. The result of a
 * program stopped by the limit is always `{ code: null, signal, timedOut: true }`,
 * with the signal that ended it, or SIGTERM when it ended with an exit code. After an interrupt
 * that onInterrupt handles, a program is started only by its cleanup; any other call never settles.
 * @type {Run}
 */
export function run(argv, opts) {
  if (stopping !== null && !cleanupScope.getStore()) return new Promise(() => {});
  if (opts.cancelled) {
    let cancelled;
    try {
      cancelled = opts.cancelled() === true;
    } catch (err) {
      return Promise.reject(err);
    }
    if (cancelled) return Promise.resolve(cancelledResult());
  }
  const limit = opts.timeoutMs ?? 300_000;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 || limit > MAX_TIMEOUT_MS) {
    return Promise.reject(new RangeError(`timeoutMs must be a positive number of milliseconds up to ${MAX_TIMEOUT_MS}, not ${String(limit)}`));
  }
  return new Promise((resolve, reject) => {
    /** @type {NodeJS.Timeout | undefined} */
    let hard;
    /** @type {NodeJS.Timeout | undefined} */
    let soft;
    let timedOut = false;
    let exited = false;
    const clear = () => {
      clearTimeout(soft);
      clearTimeout(hard);
    };
    /** @param {Omit<RunResult, 'timedOut'>} r */
    const done = (r) => resolve(timedOut ? { ...r, code: null, signal: r.signal ?? 'SIGTERM', timedOut: true } : r);
    const child = execFile(
      argv[0],
      argv.slice(1),
      { cwd: opts.cwd, env: opts.env !== undefined ? { ...opts.env } : childEnv(process.env, opts.extraEnv ?? {}), encoding: 'utf8', maxBuffer: opts.maxBuffer ?? 512 * 1024 * 1024, windowsHide: true, shell: false },
      (err, stdout, stderr) => {
        clear();
        const e = /** @type {any} */ (err);
        const out = typeof stdout === 'string' ? stdout : '';
        const errText = typeof stderr === 'string' ? stderr : '';
        if (!e) {
          done({ code: 0, signal: null, stdout: out, stderr: errText });
          return;
        }
        if (typeof e.code === 'number') {
          done({ code: e.code, signal: e.signal ?? null, stdout: out, stderr: errText });
          return;
        }
        if ((e.code === null || e.code === undefined) && e.signal) {
          done({ code: null, signal: e.signal, stdout: out, stderr: errText });
          return;
        }
        reject(e);
      },
    );
    if (!cleanupScope.getStore()) started.add(child);
    child.on('exit', () => { exited = true; started.delete(child); });
    child.on('error', () => { started.delete(child); });
    soft = setTimeout(() => {
      if (!exited) {
        timedOut = true;
        child.kill('SIGTERM');
        hard = setTimeout(() => { child.kill('SIGKILL'); }, KILL_GRACE_MS);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, limit);
    child.stdin?.on('error', () => {});
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/**
 * Run `fn` over items with at most `limit` in flight; results keep input order.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} fn
 * @param {number} [limit]
 * @returns {Promise<R[]>}
 */
export async function mapConcurrent(items, fn, limit = availableParallelism()) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** @type {Set<import('node:child_process').ChildProcess>} */
const started = new Set();
/** @type {NodeJS.Signals | null} */
let stopping = null;
const cleanupScope = new AsyncLocalStorage();
/**
 * The most rounds of cleanups after a signal: a round runs the cleanups of the guards that were
 * added since the last one. A cleanup that adds a guard in every round cannot hold the process:
 * after this many rounds it ends by the signal.
 */
export const MAX_CLEANUP_ROUNDS = 64;

/** The signals that onInterrupt handles. */
const INTERRUPTS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

/** @typedef {(() => void) & { readonly signal: NodeJS.Signals | null, finish: () => Promise<any> }} InterruptGuard */

/**
 * @typedef {object} Guard
 * @property {() => unknown} cleanup
 * @property {Promise<unknown> | null} result the one run of the cleanup, once it started
 * @property {'active' | 'taken' | 'removed'} state taken: a signal runs its cleanup
 */

/** @type {Guard[]} */
const guards = [];
let listening = false;

/**
 * @param {Guard} g
 * @returns {Promise<unknown>} the one run of the cleanup of the guard, inside the scope of a cleanup
 */
function cleanupOf(g) {
  g.result ??= Promise.resolve().then(() => cleanupScope.run(true, g.cleanup));
  return g.result;
}

/**
 * Stop a started program as the time limit does: the signal that it cannot ignore, and its pipes
 * closed on this side, so that its call of `run` settles also when a child of it holds them.
 * @param {import('node:child_process').ChildProcess} child
 */
function stop(child) {
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** @param {NodeJS.Signals} signal */
function onSignal(signal) {
  if (stopping !== null) return;
  stopping = signal;
  for (const child of started) stop(child);
  (async () => {
    for (let round = 0; ; round++) {
      const taken = guards.splice(0).reverse();
      if (taken.length === 0 || round === MAX_CLEANUP_ROUNDS) {
        for (const s of INTERRUPTS) process.off(s, onSignal);
        listening = false;
        process.kill(process.pid, signal);
        return;
      }
      for (const g of taken) g.state = 'taken';
      for (const g of taken) {
        try {
          await cleanupOf(g);
        } catch {
        }
      }
    }
  })();
}

/** Take the listeners away once no guard is left, after the event loop had a turn to deliver a waiting signal. */
function release() {
  setImmediate(() => setImmediate(() => {
    if (guards.length === 0 && listening && stopping === null) {
      for (const s of INTERRUPTS) process.off(s, onSignal);
      listening = false;
    }
  }));
}

/**
 * While a piece of work runs: on the first SIGINT, SIGTERM or SIGHUP, stop every program that
 * `run` started outside a cleanup and that still runs (SIGKILL, its pipes closed), run the cleanups
 * of all guards that are active (the newest first, each once; a cleanup may start programs through
 * `run`, and they are never stopped), then the cleanups of the guards that were added meanwhile
 * (by a cleanup or by work that was still running), round after round, and end the process by that
 * same signal in the same synchronous step that finds no guard left, or after MAX_CLEANUP_ROUNDS
 * rounds. Further signals meanwhile are ignored. After the first signal `run` starts no
 * program outside a cleanup. One set of listeners serves every guard; only these listeners are
 * removed, and only after the event loop had a turn in which a waiting signal is delivered.
 * @param {() => unknown} cleanup
 * @returns {InterruptGuard} called: removes the guard without its cleanup; `finish()`: runs the
 * cleanup once while the guard stays active, gives its result and then removes the guard (after a
 * signal it does not settle outside a cleanup, because the process ends; inside a cleanup it settles,
 * so that a cleanup can wait for the cleanup of another guard); `signal`: the signal being handled while the guard
 * is active, or null
 */
export function onInterrupt(cleanup) {
  /** @type {Guard} */
  const guard = { cleanup, result: null, state: 'active' };
  guards.push(guard);
  if (!listening) {
    for (const s of INTERRUPTS) process.on(s, onSignal);
    listening = true;
  }
  const drop = () => {
    if (guard.state !== 'active' || stopping !== null) return;
    guard.state = 'removed';
    const at = guards.indexOf(guard);
    if (at >= 0) guards.splice(at, 1);
    release();
  };
  const finish = async () => {
    try {
      return await cleanupOf(guard);
    } finally {
      if (stopping !== null && !cleanupScope.getStore()) await new Promise(() => {});
      drop();
    }
  };
  const remove = Object.assign(() => drop(), { finish });
  return /** @type {InterruptGuard} */ (Object.defineProperty(remove, 'signal', { get: () => (guard.state === 'removed' ? null : stopping), enumerable: true }));
}
