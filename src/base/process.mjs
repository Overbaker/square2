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
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, timedOut?: boolean }} RunResult
 *   timedOut: true when the time limit passed before the program ended
 * @typedef {{ cwd: string, input?: string, timeoutMs?: number, extraEnv?: Record<string, string | undefined>, maxBuffer?: number }} RunOptions
 * @typedef {(argv: string[], opts: RunOptions) => Promise<RunResult>} Run
 */

/** The longest time limit a timer can hold. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** How long a program may outlive the first signal of the time limit before it gets SIGKILL. */
export const KILL_GRACE_MS = 1000;

/**
 * Run argv without a shell, with the allow-listed environment. A program that
 * cannot be started rejects with its error (`code: 'ENOENT'` when it is missing);
 * a `timeoutMs` that is no positive number up to MAX_TIMEOUT_MS rejects with a
 * RangeError before anything starts. When the time limit passes while the program runs, it
 * gets SIGTERM and the output pipes are closed on this side; when it still runs
 * KILL_GRACE_MS later it gets SIGKILL, which it cannot ignore. The result of a
 * program stopped by the limit is always `{ code: null, signal, timedOut: true }`,
 * with the signal that ended it, or SIGTERM when it ended with an exit code.
 * @type {Run}
 */
export function run(argv, opts) {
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
      { cwd: opts.cwd, env: childEnv(process.env, opts.extraEnv ?? {}), encoding: 'utf8', maxBuffer: opts.maxBuffer ?? 512 * 1024 * 1024, windowsHide: true, shell: false },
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
    child.on('exit', () => { exited = true; });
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
