import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, lstatSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCheck } from '../../src/kernel/run.mjs';
import { ENGINE_ID, TODAY, baseModel, createRepo, git, modelTexts, tempDir } from './model-fixture.mjs';

export { ENGINE_ID, TODAY };
export { cleanup } from './model-fixture.mjs';

/** A line that the engine guardrail of model-fixture reports. */
export const VIOLATION = "import x from 'vendor';\n";

/** The id of the candidate guardrail of these tests. */
export const CANDIDATE_ID = 'S2-NO-EVAL';

/**
 * A committed repository with the model of model-fixture and three commits: c0 (the model, clean),
 * c1 (adds a file with a violation of the engine guardrail and a call of eval), c2 (unrelated).
 */
export function historyRepo() {
  const repo = createRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/b.ts', `${VIOLATION}export const y = eval('1');\n`);
  const c1 = repo.commit('add a violation');
  repo.put('docs/note.md', 'note\n');
  const c2 = repo.commit('unrelated');
  return { repo, c0, c1, c2 };
}

/**
 * A repository whose first two commits have no model: c0 (clean), c1 (adds a violation of the
 * engine guardrail), c2 (adopts the model of model-fixture).
 */
export function preAdoptionRepo() {
  const root = join(tempDir('square2-learn-'), 'repo');
  mkdirSync(join(root, 'src'), { recursive: true });
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'src', 'app.ts'), 'export const app = 1;\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'clean']);
  const c0 = git(root, ['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'src', 'b.ts'), VIOLATION);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'defect']);
  const c1 = git(root, ['rev-parse', 'HEAD']);
  for (const [path, text] of Object.entries(modelTexts(baseModel()))) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'adopt']);
  return { root, c0, c1, c2: git(root, ['rev-parse', 'HEAD']) };
}

/**
 * @param {Record<string, any>} [fields]
 * @returns {Record<string, any>} a proposed engine guardrail that reports a call of eval in src/
 */
export function candidateRecord(fields = {}) {
  return {
    id: CANDIDATE_ID,
    kind: 'engine',
    state: 'proposed',
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'team-core',
    law: 'Application code does not call eval.',
    proof: null,
    check: { engine: 'pattern', options: { pattern: 'eval[(]' } },
    scope: ['src/**'],
    instead: 'parse the value instead of evaluating it',
    ...fields,
  };
}

/**
 * Write a candidate file and its fixtures into a new temporary directory outside every repository.
 * @param {unknown} record
 * @param {{ bad?: Record<string, string>, good?: Record<string, string> }} [fixtures]
 * @returns {{ dir: string, file: string, fixtures: string }}
 */
export function candidateFiles(record, fixtures = {}) {
  const dir = tempDir('square2-candidate-');
  const file = join(dir, 'guardrail.json');
  writeFileSync(file, typeof record === 'string' ? record : `${JSON.stringify(record, null, 2)}\n`);
  const bad = fixtures.bad ?? { 'src/a.ts': "export const a = eval('1');\n" };
  const good = fixtures.good ?? { 'src/a.ts': 'export const a = 1;\n' };
  for (const [side, files] of /** @type {Array<[string, Record<string, string>]>} */ ([['bad', bad], ['good', good]])) {
    for (const [path, text] of Object.entries(files)) {
      const abs = join(dir, 'fixtures', side, path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    }
  }
  return { dir, file, fixtures: join(dir, 'fixtures') };
}

/**
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {string[]} every entry below the directory, ignored ones included, with its kind
 */
function listing(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const st = lstatSync(join(dir, name));
    out.push(`${prefix}${name}${st.isDirectory() ? '/' : st.isSymbolicLink() ? '@' : ''}`);
    if (st.isDirectory()) out.push(...listing(join(dir, name), `${prefix}${name}/`));
  }
  return out;
}

/**
 * What a replay must leave as it was: HEAD, the status with ignored files, the index, the
 * worktrees and every entry below .square2.
 * @param {string} root
 */
export function treeState(root) {
  return {
    head: git(root, ['rev-parse', 'HEAD']),
    status: git(root, ['status', '--porcelain=v2', '--untracked-files=all', '--ignored']),
    index: git(root, ['ls-files', '-s']),
    worktrees: git(root, ['worktree', 'list', '--porcelain']),
    square2: listing(join(root, '.square2')),
  };
}

/**
 * Whether a direct run of the pipeline on a checkout of `sha` reports a finding of `id`: a second
 * clone of the repository is checked out at the commit and checked with only that guardrail.
 * @param {string} clone a clone made by cloneOf
 * @param {string} sha
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function directFires(clone, sha, id) {
  git(clone, ['checkout', '-q', '--detach', '--force', sha]);
  git(clone, ['clean', '-ffdxq']);
  const result = await runCheck({ root: clone, only: [id], today: TODAY, base: sha });
  if (result.exitCode === 2) throw new Error(`the direct run could not judge ${id} on ${sha}: ${result.stdout.join('\n')}`);
  const stats = /** @type {Record<string, { hits: number }>} */ (result.report.guardrails)[id];
  return (stats?.hits ?? 0) > 0;
}

/**
 * A memo of direct runs on one clone: each commit is run once.
 * @param {string} clone
 * @param {string} id
 * @returns {(sha: string) => Promise<boolean>}
 */
export function directRuns(clone, id) {
  /** @type {Map<string, boolean>} */
  const seen = new Map();
  return async (sha) => {
    const known = seen.get(sha);
    if (known !== undefined) return known;
    const fires = await directFires(clone, sha, id);
    seen.set(sha, fires);
    return fires;
  };
}

/**
 * @param {string} root
 * @returns {string} the UTC date YYYY-MM-DD of the committer time of HEAD
 */
export function headDay(root) {
  return new Date(Number(git(root, ['log', '-1', '--format=%ct'])) * 1000).toISOString().slice(0, 10);
}

/**
 * @param {string} root
 * @returns {string} a clone of depth 1 of the repository in a temporary directory
 */
export function shallowCloneOf(root) {
  const dir = join(tempDir('square2-shallow-'), 'clone');
  git(dirname(dir), ['clone', '-q', '--depth', '1', `file://${root}`, dir]);
  return dir;
}

/** The files of a model of the format before 0.2: a YAML setting, a rule file, a baseline of version 1 and an old lock. */
export const OLD_FORMAT_FILES = Object.freeze({
  '.square2/config.yaml': 'require_provenance: false\n',
  '.square2/rules/suppressions.yaml': 'rules:\n  - id: S2-OLD-RULE\n    engine: suppressions\n    scope: src/**\n',
  '.square2/baseline.json': `${JSON.stringify({ schema_version: 1, entries: [{ fingerprint: 'a'.repeat(64), rule_id: 'S2-OLD-RULE', count: 1 }] }, null, 2)}\n`,
  '.square2/lock.json': `${JSON.stringify({ version: '0.1.2', files: { 'bin/square2.mjs': 'b'.repeat(64) } }, null, 2)}\n`,
});

/**
 * A repository whose first two commits hold a model of the old format: c0 (clean), c1 (adds a
 * violation of the engine guardrail), c2 (replaces the old files with the model of model-fixture).
 */
export function oldFormatRepo() {
  const root = join(tempDir('square2-learn-'), 'repo');
  /** @param {Record<string, string>} files */
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  write({ ...OLD_FORMAT_FILES, 'src/app.ts': 'export const app = 1;\n' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'old format']);
  const c0 = git(root, ['rev-parse', 'HEAD']);
  write({ 'src/b.ts': VIOLATION });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'defect']);
  const c1 = git(root, ['rev-parse', 'HEAD']);
  git(root, ['rm', '-q', '-r', '--', '.square2']);
  write(modelTexts(baseModel()));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'adopt']);
  return { root, c0, c1, c2: git(root, ['rev-parse', 'HEAD']) };
}

/**
 * @param {string} root
 * @returns {string} a new clone of the repository in a temporary directory
 */
export function cloneOf(root) {
  const dir = join(tempDir('square2-clone-'), 'clone');
  git(dirname(dir), ['clone', '-q', root, dir]);
  return dir;
}

/**
 * Add `n` empty commits on top of HEAD of the current branch in one run of git fast-import, each
 * with the committer time of now.
 * @param {string} root
 * @param {number} n
 */
export function emptyCommits(root, n) {
  const branch = git(root, ['symbolic-ref', 'HEAD']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const now = Math.floor(Date.now() / 1000);
  const parts = [];
  for (let i = 0; i < n; i++) {
    parts.push(`commit ${branch}\ncommitter fixture <fixture@example.invalid> ${now} +0000\ndata 6\nempty\n${i === 0 ? `from ${head}\n` : ''}\n`);
  }
  const r = spawnSync('git', ['fast-import', '--quiet'], { cwd: root, input: parts.join(''), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git fast-import failed: ${r.stderr}`);
  git(root, ['reset', '-q', '--hard']);
}

/**
 * Commit everything staged, with the author and committer time `iso`.
 * @param {string} root
 * @param {string} iso
 * @param {string} message
 * @returns {string} the commit id
 */
export function commitAt(root, iso, message) {
  const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', message], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  });
  if (r.status !== 0) throw new Error(`git commit failed: ${r.stderr}`);
  return git(root, ['rev-parse', 'HEAD']);
}

/**
 * An error of the operating system, as node:fs throws it.
 * @param {string} code
 * @returns {Error}
 */
export function osError(code) {
  return Object.assign(new Error(`${code}: operation failed`), { code, errno: -13 });
}
