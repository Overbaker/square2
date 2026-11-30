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
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }} RunResult
 * @typedef {{ cwd: string, input?: string, timeoutMs?: number, extraEnv?: Record<string, string | undefined>, maxBuffer?: number }} RunOptions
 * @typedef {(argv: string[], opts: RunOptions) => Promise<RunResult>} Run
 */

/**
 * Run argv without a shell, with the allow-listed environment. A program that
 * cannot be started rejects with its error (`code: 'ENOENT'` when it is missing).
 * @type {Run}
 */
export function run(argv, opts) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      argv[0],
      argv.slice(1),
      { cwd: opts.cwd, env: childEnv(process.env, opts.extraEnv ?? {}), encoding: 'utf8', maxBuffer: opts.maxBuffer ?? 512 * 1024 * 1024, timeout: opts.timeoutMs ?? 300_000, windowsHide: true, shell: false },
      (err, stdout, stderr) => {
        const e = /** @type {any} */ (err);
        const out = typeof stdout === 'string' ? stdout : '';
        const errText = typeof stderr === 'string' ? stderr : '';
        if (!e) {
          resolve({ code: 0, signal: null, stdout: out, stderr: errText });
          return;
        }
        if (typeof e.code === 'number') {
          resolve({ code: e.code, signal: e.signal ?? null, stdout: out, stderr: errText });
          return;
        }
        if ((e.code === null || e.code === undefined) && e.signal) {
          resolve({ code: null, signal: e.signal, stdout: out, stderr: errText });
          return;
        }
        reject(e);
      },
    );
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
