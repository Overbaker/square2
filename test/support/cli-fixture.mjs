import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '../../src/base/schema.mjs';
import { main } from '../../src/cli/main.mjs';
import { fakeResolveBin, fakeRun } from './engine-fakes.mjs';
import { BUILTIN_ID, TODAY, createRepo, git, tempDir } from './model-fixture.mjs';

export { TODAY };

export const REPO = fileURLToPath(new URL('../..', import.meta.url));
export const BIN = join(REPO, 'bin', 'square2.mjs');
export const REPORT_SCHEMA = JSON.parse(readFileSync(join(REPO, 'schemas', 'report.v2.json'), 'utf8'));
const TYPESCRIPT = join(REPO, 'node_modules', 'typescript');

process.env.SQUARE2_TYPESCRIPT ??= TYPESCRIPT;

/**
 * @typedef {object} CliOptions
 * @property {string} cwd
 * @property {Record<string, string>} [env] added to SQUARE2_TODAY
 * @property {boolean} [fakes] run with the fake depcruise, eslint and ruff of engine-fakes.mjs
 * @property {import('../../src/base/process.mjs').Run} [run]
 * @property {string} [toolRoot]
 */

/**
 * The command line in this process.
 * @param {string[]} args
 * @param {CliOptions} opts
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function cli(args, opts) {
  let stdout = '';
  let stderr = '';
  /** @type {import('../../src/cli/main.mjs').CliIO} */
  const io = {
    cwd: opts.cwd,
    env: { SQUARE2_TODAY: TODAY, ...(opts.env ?? {}) },
    stdout: (t) => { stdout += t; },
    stderr: (t) => { stderr += t; },
  };
  if (opts.fakes) {
    io.run = fakeRun;
    io.resolveBin = fakeResolveBin;
  }
  if (opts.run) io.run = opts.run;
  if (opts.toolRoot) io.toolRoot = opts.toolRoot;
  const code = await main(args, io);
  return { code, stdout, stderr };
}

/**
 * The real binary as a child process.
 * @param {string[]} args
 * @param {{ cwd: string, env?: Record<string, string>, bin?: string }} opts
 * @returns {{ code: number | null, stdout: string, stderr: string }}
 */
export function bin(args, opts) {
  const r = spawnSync(process.execPath, [opts.bin ?? BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: { ...process.env, SQUARE2_TODAY: TODAY, SQUARE2_TYPESCRIPT: TYPESCRIPT, ...(opts.env ?? {}) },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * @param {{ code: number | null, stdout: string, stderr: string }} r
 * @returns {string} both streams, for an assertion message
 */
export function shown(r) {
  return `exit ${r.code}\n${r.stdout}--\n${r.stderr}`;
}

/**
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {string[]} every entry below the directory, ignored ones and .git included, with its kind and size
 */
export function listing(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (prefix === '' && name === '.git') continue;
    const st = lstatSync(join(dir, name));
    out.push(`${prefix}${name}${st.isDirectory() ? '/' : st.isSymbolicLink() ? '@' : ` ${st.size} ${st.mtimeMs}`}`);
    if (st.isDirectory()) out.push(...listing(join(dir, name), `${prefix}${name}/`));
  }
  return out;
}

/**
 * What a command that writes nothing must leave as it was: the status with ignored files, the
 * index and every entry of the work tree with its size and time.
 * @param {string} root
 */
export function snapshot(root) {
  return {
    status: git(root, ['status', '--porcelain=v2', '--untracked-files=all', '--ignored']),
    index: git(root, ['ls-files', '-s']),
    files: listing(root),
  };
}

/**
 * @param {unknown} report
 * @returns {string[]} the schema errors of a report of version 2
 */
export function reportErrors(report) {
  return validate(report, REPORT_SCHEMA).map((e) => `${e.pointer || '/'} ${e.message}`);
}

/**
 * Write a file below root, creating its directory.
 * @param {string} root
 * @param {string} path
 * @param {string} text
 */
export function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * A source repository of the tool, built from this work tree with `version` in
 * src/base/version.mjs and committed once.
 * @param {{ version?: string, extra?: (src: string) => void }} [opts]
 * @returns {{ src: string, sha: string }}
 */
export function toolSource(opts = {}) {
  const src = join(tempDir('square2-tool-src-'), 'square2');
  mkdirSync(src);
  for (const name of ['bin', 'src', 'schemas', 'prompts', 'templates', 'LICENSE', 'package.json']) cpSync(join(REPO, name), join(src, name), { recursive: true });
  if (opts.version) writeFileSync(join(src, 'src', 'base', 'version.mjs'), `export const VERSION = '${opts.version}';\n`);
  if (opts.extra) opts.extra(src);
  git(src, ['init', '-q']);
  git(src, ['add', '-A']);
  git(src, ['commit', '-q', '-m', 'release']);
  return { src, sha: git(src, ['rev-parse', 'HEAD']) };
}

/**
 * A committed repository with the model of model-fixture without its built-in guardrail: the
 * pattern guardrail S2-NO-VENDOR in enforce, with fixtures, and one external guardrail.
 * @param {(m: import('./model-fixture.mjs').ModelSpec) => void} [edit]
 */
export function simpleRepo(edit) {
  return createRepo((m) => {
    m.guardrails = m.guardrails.filter((g) => g.id !== BUILTIN_ID);
    if (edit) edit(m);
  });
}

/** A line that S2-NO-VENDOR reports. */
export const VIOLATION = "import x from 'vendor';\n";
