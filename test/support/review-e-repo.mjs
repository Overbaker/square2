import { spawnSync } from 'node:child_process';
import { copyFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewRepo, tempDir } from './review-repo.mjs';

export const NOW = new Date('2026-11-20T08:00:00Z');
export const REPO = fileURLToPath(new URL('../..', import.meta.url));
/** built at run time so no credential-shaped literal sits in the repository */
export const TOKEN = ['gh', 'p_', 'A1b2C3d4'.repeat(5)].join('');
export const GH = { GITHUB_TOKEN: 'tok', GITHUB_REPOSITORY: 'octo/demo' };

/**
 * git in `cwd` with fixed author and, with `date`, fixed author and committer dates.
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} [date]
 * @returns {string}
 */
export function g(cwd, args, date) {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

/**
 * A review repository whose first commit (the model and `files`) is dated 2026-11-18.
 * @param {{ review?: Record<string, any> | null, policy?: Record<string, any>, files?: Record<string, string> }} [o]
 */
export function datedRepo(o = {}) {
  const repo = reviewRepo({ ...o, commit: false });
  g(repo.root, ['commit', '--quiet', '-m', 'base'], '2026-11-18T00:00:00Z');
  /** @param {string} path @param {string} text */
  const put = (path, text) => {
    mkdirSync(dirname(join(repo.root, path)), { recursive: true });
    writeFileSync(join(repo.root, path), text);
    g(repo.root, ['add', '-A', '--', path]);
  };
  /** @param {string} message @param {string} date */
  const commit = (message, date) => {
    g(repo.root, ['commit', '--quiet', '--allow-empty', '-m', message], date);
    return g(repo.root, ['rev-parse', 'HEAD']);
  };
  return { root: repo.root, base: g(repo.root, ['rev-parse', 'HEAD']), put, commit };
}

/**
 * A copy of the fake codex in a new temporary directory; it records what it saw in observed.jsonl beside it.
 * @returns {{ dir: string, bin: string }}
 */
export function fakeCodex() {
  const dir = tempDir('square2-e-codex-');
  const bin = join(dir, 'codex');
  copyFileSync(join(REPO, 'test', 'fixtures', 'fake-codex.mjs'), bin);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

/**
 * The environment of the analysis step with the fake codex.
 * @param {string} bin
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string | undefined>}
 */
export function runEnv(bin, extra = {}) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, SQUARE2_CODEX_BIN: bin, SQ2_AZURE_OPENAI_ENDPOINT: 'https://example.invalid/', SQ2_AZURE_OPENAI_API_KEY: 'k', ...extra };
}
