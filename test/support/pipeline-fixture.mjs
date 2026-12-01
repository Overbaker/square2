import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeReport } from '../../src/kernel/report.mjs';
import { runCheck } from '../../src/kernel/run.mjs';
import { fakeResolveBin, fakeRun } from './engine-fakes.mjs';
import { TODAY, cleanup, tempDir } from './model-fixture.mjs';

export { TODAY, cleanup };

const REPO = fileURLToPath(new URL('../..', import.meta.url));
export const MINI_V2 = join(REPO, 'test', 'fixtures', 'mini-repo-v2', 'repo');
export const RECORDED_REPORT = join(REPO, 'test', 'fixtures', 'mini-repo-v2', 'report.json');

process.env.SQUARE2_TYPESCRIPT ??= join(REPO, 'node_modules', 'typescript');

const FIXED_DATE = '2026-11-30T12:00:00Z';

/**
 * git with a fixed author, committer and date, so that a commit of the same tree has the same id.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string} standard output, trimmed
 */
export function gitFixed(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * A committed copy of the mini repository of version 2 in a temporary directory.
 * @returns {string} its root
 */
export function copyMiniRepoV2() {
  const dir = join(tempDir('square2-mini-v2-'), 'repo');
  cpSync(MINI_V2, dir, { recursive: true });
  gitFixed(dir, ['init', '-q']);
  gitFixed(dir, ['add', '-A']);
  gitFixed(dir, ['commit', '-q', '-m', 'initial']);
  return dir;
}

/**
 * Write a file below root (creating its directory).
 * @param {string} root
 * @param {string} path
 * @param {string} text
 */
export function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * @param {string} root
 * @param {string} path
 * @param {(text: string) => string} edit
 */
export function edit(root, path, edit) {
  writeFileSync(join(root, path), edit(readFileSync(join(root, path), 'utf8')));
}

/**
 * runCheck on the mini repository with the fake depcruise, eslint and ruff of engine-fakes.mjs.
 * @param {string} root
 * @param {Partial<import('../../src/kernel/run.mjs').CheckOptions>} [opts]
 */
export async function checkMini(root, opts = {}) {
  const result = await runCheck({ root, today: TODAY, run: fakeRun, resolveBin: fakeResolveBin, concurrency: 4, ...opts });
  return { ...result, text: serializeReport(result.report) };
}

/**
 * @param {{ stdout: string[], stderr: string[] }} r
 * @returns {string} both streams, for an assertion message
 */
export function shown(r) {
  return [...r.stdout, '--', ...r.stderr].join('\n');
}
