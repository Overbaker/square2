import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatModelFile } from '../../src/model/load.mjs';
import { bin, toolSource } from './cli-fixture.mjs';
import { git, tempDir } from './model-fixture.mjs';

/**
 * A stand-in for the vendored tool: it appends its arguments and its own path to the file named by
 * STAND_IN_LOG and exits with STAND_IN_EXIT (default 0). Run as `check --cache-report` with an exit
 * code below 2, it keeps a report of HEAD where the real check does; `archive` removes its sources
 * unless STAND_IN_KEEP is 1; `get` prints STAND_IN_STDOUT (default main).
 */
const STAND_IN = `import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
appendFileSync(process.env.STAND_IN_LOG, JSON.stringify({ tool: fileURLToPath(import.meta.url), copy: COPY, args }) + '\\n');
const code = Number(process.env.STAND_IN_EXIT ?? '0');
if (args[0] === 'check' && args.includes('--cache-report') && code < 2) {
  const out = (a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
  const sha = out(['rev-parse', 'HEAD']);
  const dir = join(out(['rev-parse', '--path-format=absolute', '--git-dir']), 'square2-reports', sha);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'square2-' + sha + '-stand-in.json'), '{}\\n');
}
if (args[0] === 'archive' && process.env.STAND_IN_KEEP !== '1') for (const f of args.slice(5)) rmSync(f, { force: true });
if (args[0] === 'get') console.log(process.env.STAND_IN_STDOUT ?? 'main');
process.exit(code);
`;

/**
 * @param {string} copy the name that the stand-in logs as its copy
 * @returns {string}
 */
export function standIn(copy) {
  return STAND_IN.replace('COPY', JSON.stringify(copy));
}

/** The environment of a child without the variables that git sets for a hook. */
function cleanEnv() {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') && v !== undefined) env[k] = v;
  return env;
}

/**
 * @param {string} root
 * @param {string} path
 * @param {string} text
 */
function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * @param {string} log
 * @returns {Array<{ tool: string, copy: string, args: string[] }>}
 */
export function logged(log) {
  let text = '';
  try {
    text = readFileSync(log, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

/**
 * A scratch repository with two commits, the hook of the templates and the stand-in tool at
 * tools/square2/bin/square2.mjs.
 * @param {string} hook the path of the hook template
 */
export function hookRepo(hook) {
  const dir = tempDir('square2-hook-');
  const root = join(dir, 'repo');
  const log = join(dir, 'log');
  mkdirSync(root);
  git(root, ['init', '--quiet']);
  put(root, 'a.txt', 'one\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'one']);
  const parent = git(root, ['rev-parse', 'HEAD']);
  put(root, 'tools/square2/bin/square2.mjs', standIn('work tree'));
  mkdirSync(join(root, '.githooks'));
  copyFileSync(hook, join(root, '.githooks', 'pre-push'));
  chmodSync(join(root, '.githooks', 'pre-push'), 0o755);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'two']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const gitDir = git(root, ['rev-parse', '--path-format=absolute', '--git-dir']);
  /**
   * Run the hook as git runs it for a push to origin.
   * @param {string} input the lines of the pushed refs
   * @param {Record<string, string>} [env]
   */
  const push = (input, env = {}) => {
    const r = spawnSync('sh', [join(root, '.githooks', 'pre-push'), 'origin', 'https://127.0.0.1/none.git'], { cwd: root, input, encoding: 'utf8', env: { ...cleanEnv(), STAND_IN_LOG: log, ...env } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { root, log, head, parent, gitDir, push };
}

/**
 * A scratch origin whose base commit holds the stand-in tool at tools/square2 and whose head
 * commit replaces that tool and adds a file, as a pull request that replaces the tool would.
 * `model: false` leaves .square2/policy.json and the tool out of the base (an adoption);
 * `tool: false` leaves only the tool out of the base. `square2` gives the base another form of
 * .square2 with the tool: `link` (a symbolic link to a directory with policy.json), `file` (a
 * file), `no-policy` (a directory without policy.json) or `policy-link` (policy.json is a symbolic
 * link to a file). The head always holds both, with a .square2 directory.
 * @param {{ model?: boolean, tool?: boolean, square2?: 'link' | 'file' | 'no-policy' | 'policy-link' }} [o]
 */
export function judgeOrigin(o = {}) {
  const dir = tempDir('square2-judge-wf-');
  const origin = join(dir, 'origin');
  mkdirSync(origin);
  git(origin, ['init', '--quiet']);
  put(origin, 'base.txt', 'base\n');
  if (o.model !== false && o.tool !== false) put(origin, 'tools/square2/bin/square2.mjs', standIn('base'));
  if (o.square2 === undefined && o.model !== false) put(origin, '.square2/policy.json', '{}\n');
  if (o.square2 === 'link') {
    put(origin, 'model/policy.json', '{}\n');
    symlinkSync('model', join(origin, '.square2'));
  }
  if (o.square2 === 'file') put(origin, '.square2', '{}\n');
  if (o.square2 === 'no-policy') put(origin, '.square2/review-context.md', 'context\n');
  if (o.square2 === 'policy-link') {
    put(origin, 'policy.json', '{}\n');
    mkdirSync(join(origin, '.square2'));
    symlinkSync('../policy.json', join(origin, '.square2', 'policy.json'));
  }
  git(origin, ['add', '-A']);
  git(origin, ['commit', '--quiet', '-m', 'base']);
  const base = git(origin, ['rev-parse', 'HEAD']);
  git(origin, ['checkout', '--quiet', '-b', 'topic']);
  if (o.square2 === 'link' || o.square2 === 'file') git(origin, ['rm', '--quiet', '.square2']);
  if (o.square2 === 'policy-link') git(origin, ['rm', '--quiet', '.square2/policy.json']);
  put(origin, 'tools/square2/bin/square2.mjs', standIn('head'));
  put(origin, '.square2/policy.json', '{"head": true}\n');
  put(origin, 'head-only.txt', 'head\n');
  git(origin, ['add', '-A']);
  git(origin, ['commit', '--quiet', '-m', 'head']);
  const head = git(origin, ['rev-parse', 'HEAD']);
  git(origin, ['checkout', '--quiet', 'main']);
  const work = join(dir, 'work');
  const temp = join(dir, 'runner-temp');
  mkdirSync(work);
  mkdirSync(temp);
  return { dir, origin, base, head, work, temp, log: join(dir, 'log') };
}

/**
 * A scratch origin made as the README of the templates says: the templates copied, the tool of this
 * work tree vendored, one commit `base`. Each `heads` entry is a branch of one commit after the
 * base that sets the policy key `max_exception_ttl_days` to its value.
 * @param {Record<string, number>} heads branch name to the value
 * @param {string} templates the directory of the consumer templates
 */
export function vendoredOrigin(heads, templates) {
  const dir = tempDir('square2-judge-real-');
  const origin = join(dir, 'origin');
  mkdirSync(origin);
  git(origin, ['init', '--quiet']);
  cpSync(templates, origin, { recursive: true });
  const { src, sha } = toolSource();
  const r = bin(['vendor', '--from', src, '--ref', sha], { cwd: origin });
  if (r.code !== 0) throw new Error(`vendor failed: ${r.stdout}${r.stderr}`);
  git(origin, ['add', '-A']);
  git(origin, ['commit', '--quiet', '-m', 'base']);
  const base = git(origin, ['rev-parse', 'HEAD']);
  /** @type {Record<string, string>} */
  const shas = {};
  for (const [name, ttl] of Object.entries(heads)) {
    git(origin, ['checkout', '--quiet', '-b', name, base]);
    const policy = JSON.parse(readFileSync(join(origin, '.square2', 'policy.json'), 'utf8'));
    policy.max_exception_ttl_days = ttl;
    writeFileSync(join(origin, '.square2', 'policy.json'), formatModelFile(policy));
    git(origin, ['commit', '--quiet', '-am', name]);
    shas[name] = git(origin, ['rev-parse', 'HEAD']);
  }
  git(origin, ['checkout', '--quiet', 'main']);
  /** A new empty work directory and runner temporary directory. */
  const fresh = () => {
    const run = tempDir('square2-judge-run-');
    mkdirSync(join(run, 'work'));
    mkdirSync(join(run, 'temp'));
    return { work: join(run, 'work'), temp: join(run, 'temp') };
  };
  return { dir, origin, base, heads: shas, fresh };
}

/** The keys of a step that `runSteps` runs as GitHub does. */
const STEP_KEYS = Object.freeze(['name', 'id', 'if', 'env', 'run', 'shell', 'uses', 'with']);

/**
 * The arguments of bash for a step, as GitHub runs it on Linux: `shell: bash` is
 * `bash --noprofile --norc -eo pipefail`, no shell is `bash -e`.
 * @param {any} step
 * @returns {string[]}
 */
export function shellOf(step) {
  if (step.shell === undefined) return ['-e'];
  if (step.shell === 'bash') return ['--noprofile', '--norc', '-eo', 'pipefail'];
  throw new Error(`no stand-in for shell ${String(step.shell)}`);
}

/**
 * Whether a step runs: no `if`, `always()`, or `steps.<id>.outputs.<name> == '<value>'`.
 * @param {any} step
 * @param {Record<string, Record<string, string>>} outputs
 * @returns {boolean}
 */
function runs(step, outputs) {
  if (step.if === undefined || step.if === 'always()') return true;
  const m = /^steps\.([\w-]+)\.outputs\.([\w-]+) == '([^']*)'$/.exec(String(step.if).trim());
  if (!m) throw new Error(`no stand-in for the condition ${String(step.if)}`);
  return outputs[String(m[1])]?.[String(m[2])] === m[3];
}

/**
 * Run the run scripts of a job's steps in order, as GitHub runs them (the shell of `shellOf`, the
 * condition of `if`, the outputs through GITHUB_OUTPUT), each with its env; the expressions of the
 * env are given by `values`. Stops at the first failing step. A step with a key that it does not
 * run as GitHub does (`continue-on-error`, `working-directory`, ...) is an error.
 * @param {any[]} steps
 * @param {{ cwd: string, values: Record<string, string>, env: Record<string, string> }} o
 * @returns {{ code: number | null, stdout: string, stderr: string, ran: string[], outputs: Record<string, Record<string, string>> }}
 */
export function runSteps(steps, o) {
  let stdout = '';
  let stderr = '';
  /** @type {string[]} */
  const ran = [];
  /** @type {Record<string, Record<string, string>>} */
  const outputs = {};
  const outputFile = join(String(o.env.RUNNER_TEMP ?? o.cwd), '.github-output');
  for (const s of steps) {
    const unknown = Object.keys(s).filter((k) => !STEP_KEYS.includes(k));
    if (unknown.length > 0) throw new Error(`no stand-in for the step key ${unknown.join(', ')}`);
    if (typeof s.run !== 'string' || !runs(s, outputs)) continue;
    /** @type {Record<string, string>} */
    const env = {};
    for (const [k, v] of Object.entries(s.env ?? {})) {
      const text = String(v);
      const m = /^\$\{\{ (.+) \}\}$/.exec(text);
      if (m && !Object.hasOwn(o.values, /** @type {string} */ (m[1]))) throw new Error(`no value for ${text}`);
      env[k] = m ? /** @type {string} */ (o.values[/** @type {string} */ (m[1])]) : text;
    }
    writeFileSync(outputFile, '');
    const r = spawnSync('bash', [...shellOf(s), '-c', s.run], { cwd: o.cwd, encoding: 'utf8', env: { ...cleanEnv(), ...o.env, ...env, GITHUB_OUTPUT: outputFile } });
    if (typeof s.id === 'string') outputs[s.id] = Object.fromEntries(readFileSync(outputFile, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    rmSync(outputFile, { force: true });
    ran.push(String(s.name ?? ''));
    stdout += r.stdout;
    stderr += r.stderr;
    if (r.status !== 0) return { code: r.status, stdout, stderr, ran, outputs };
  }
  return { code: 0, stdout, stderr, ran, outputs };
}
