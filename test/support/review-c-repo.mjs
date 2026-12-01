import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_ID, createRepo } from './model-fixture.mjs';
import { reviewPolicy, reviewRepo, reviewSettings } from './review-repo.mjs';

export const REPO = fileURLToPath(new URL('../..', import.meta.url));

/**
 * git with a fixed identity and, with `date`, a fixed author and committer date.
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
 * Write the files and commit them with the message.
 * @param {string} dir
 * @param {string} msg
 * @param {Record<string, string>} files
 * @param {string} [date]
 * @returns {string} the commit
 */
export function commit(dir, msg, files, date = '2026-11-20T05:00:00Z') {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  g(dir, ['add', '-A']);
  g(dir, ['commit', '--quiet', '--allow-empty', '-m', msg], date);
  return g(dir, ['rev-parse', 'HEAD']);
}

/**
 * A review repository whose first commit is dated 2026-11-18 (no commit of the model fixture).
 * @param {{ review?: Record<string, any> | null, policy?: Record<string, any>, files?: Record<string, string> }} [o]
 * @returns {{ dir: string, base: string }}
 */
export function datedRepo(o = {}) {
  const r = reviewRepo({ ...o, commit: false });
  g(r.root, ['commit', '--quiet', '-m', 'base'], '2026-11-18T00:00:00Z');
  return { dir: r.root, base: g(r.root, ['rev-parse', 'HEAD']) };
}

/**
 * A committed repository with the model of the model fixture (an engine and an external guardrail
 * that run), review settings, `branch` and more guardrails.
 * @param {{ branch?: string, guardrails?: Array<Record<string, any>> }} [o]
 * @returns {string}
 */
export function gateRepo(o = {}) {
  return createRepo((m) => {
    m.guardrails = [...m.guardrails.filter((x) => x.id !== BUILTIN_ID), ...(o.guardrails ?? [])];
    m.policy = { ...m.policy, branch: o.branch ?? 'main' };
    m.review = reviewSettings({ budget: false });
  }).root;
}

/** @returns {import('../../src/review/prompt-digest.mjs').Policy} */
export function promptPolicy() {
  return { template: readFileSync(join(REPO, 'prompts', 'review.staged.md'), 'utf8'), schema: readFileSync(join(REPO, 'schemas', 'review.v1.json'), 'utf8'), reviewContext: '', enforcedRules: [], triagePatterns: [], version: '0', extraPrompts: { resolution: readFileSync(join(REPO, 'prompts', 'review.resolution.md'), 'utf8') } };
}

/**
 * A guardrail record as the review proposes it.
 * @param {string} id
 * @param {string} commitSha
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
export function candidateRecord(id, commitSha, over = {}) {
  return {
    id,
    kind: 'engine',
    state: 'proposed',
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'o',
    law: 'The code holds no marker of the defect.',
    proof: { kind: 'failure', commit: commitSha, replay: `.square2/replay/${id}.json` },
    check: { engine: 'pattern', options: { pattern: 'T' } },
    scope: ['src/**'],
    instead: 'remove the marker',
    ...over,
  };
}

export { reviewPolicy, reviewSettings };
