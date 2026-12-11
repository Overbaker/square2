import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { run } from '../../src/base/process.mjs';

const BANNED = ['pg', 'ws', 'jose', 'node:sqlite'];

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/**
 * @param {string} stdout
 * @param {number} [code]
 * @returns {import('../../src/base/process.mjs').RunResult}
 */
const ok = (stdout, code = 0) => ({ code, signal: null, stdout, stderr: '' });

/**
 * Emulates dependency-cruiser (`no-vendor`), eslint and oxlint (`no-console`, `no-debugger`) and ruff (TID251 on `requests`)
 * well enough to drive the real mapping code of the engines. Everything else runs for real.
 * @type {import('../../src/base/process.mjs').Run}
 */
export const fakeRun = async (argv, opts) => {
  const [tool, ...args] = argv;
  if (args.includes('--version')) return ok(`${tool} 0.0.0-fake\n`);
  if (tool === 'fake-depcruise') {
    const roots = args.slice(args.indexOf('--') + 1);
    const violations = [];
    for (const r of roots) {
      for (const file of walk(join(opts.cwd, r))) {
        const rel = relative(opts.cwd, file).replace(/\\/g, '/');
        if (!/\.(ts|js|mjs)$/.test(rel) || /\/test\//.test(`/${rel}`)) continue;
        for (const m of readFileSync(file, 'utf8').matchAll(/from '([^']+)'/g)) {
          if (BANNED.includes(m[1])) violations.push({ from: rel, to: `node_modules/.pnpm/${m[1]}@1.0.0/node_modules/${m[1]}/lib/index.js`, unresolvedTo: m[1], rule: { name: 'no-vendor', severity: 'error' } });
          if (m[1] === 'other') violations.push({ from: rel, to: 'other', rule: { name: 'other-rule', severity: 'error' } });
        }
      }
    }
    return ok(JSON.stringify({ summary: { violations } }), violations.length);
  }
  if (tool === 'fake-eslint') {
    const stdin = args.includes('--stdin');
    const files = stdin ? [args[args.indexOf('--stdin-filename') + 1]] : args.slice(args.indexOf('--') + 1);
    const results = files.map((f) => {
      const lines = (stdin ? opts.input ?? '' : readFileSync(isAbsolute(f) ? f : join(opts.cwd, f), 'utf8')).split('\n');
      /** @type {any[]} */
      const messages = [];
      lines.forEach((l, i) => {
        const c = l.indexOf('console.');
        if (c >= 0 && !(lines[i - 1] ?? '').includes('eslint-disable-next-line')) messages.push({ ruleId: 'no-console', line: i + 1, column: c + 1, message: 'Unexpected console statement.', severity: 2 });
        if (l.includes('debugger')) messages.push({ ruleId: 'no-debugger', line: i + 1, column: 1, message: 'Unexpected debugger statement.', severity: 2 });
      });
      return { filePath: isAbsolute(f) ? f : join(opts.cwd, f), messages };
    });
    return ok(JSON.stringify(results), results.some((r) => r.messages.length) ? 1 : 0);
  }
  if (tool === 'fake-oxlint') {
    const files = args.slice(args.indexOf('--') + 1);
    /** @type {any[]} */
    const diagnostics = [];
    for (const f of files) {
      const lines = readFileSync(isAbsolute(f) ? f : join(opts.cwd, f), 'utf8').split('\n');
      lines.forEach((l, i) => {
        const c = l.indexOf('console.');
        if (c >= 0 && !(lines[i - 1] ?? '').includes('oxlint-disable-next-line')) diagnostics.push({ message: 'Unexpected console statement.', code: 'eslint(no-console)', severity: 'error', filename: f, labels: [{ span: { offset: 0, length: 1, line: i + 1, column: c + 1 } }] });
        if (l.includes('debugger')) diagnostics.push({ message: '`debugger` statement is not allowed', code: 'eslint(no-debugger)', severity: 'error', filename: f, labels: [{ span: { offset: 0, length: 9, line: i + 1, column: 1 } }] });
      });
    }
    return ok(JSON.stringify({ diagnostics, number_of_files: files.length, number_of_rules: 2, threads_count: 1, start_time: 0 }), diagnostics.length > 0 ? 1 : 0);
  }
  if (tool === 'ruff') {
    const files = args.slice(args.indexOf('--') + 1);
    /** @type {Array<Record<string, unknown>>} */
    const out = [];
    for (const f of files) {
      readFileSync(isAbsolute(f) ? f : join(opts.cwd, f), 'utf8').split('\n').forEach((l, i) => {
        if (/^\s*import requests\b/.test(l)) out.push({ code: 'TID251', filename: isAbsolute(f) ? f : join(opts.cwd, f), location: { row: i + 1, column: 1 }, message: '`requests` is banned: use the shared client' });
      });
    }
    return ok(JSON.stringify(out));
  }
  return run(argv, opts);
};

/** @type {(name: string, pkg: string) => string[]} */
export const fakeResolveBin = (name) => [`fake-${name}`];

/**
 * A runner that records every start and then hands it to `inner`.
 * @param {import('../../src/base/process.mjs').Run} [inner]
 * @returns {{ run: import('../../src/base/process.mjs').Run, calls: { argv: string[], opts: import('../../src/base/process.mjs').RunOptions }[] }}
 */
export function recordingRun(inner = fakeRun) {
  /** @type {{ argv: string[], opts: import('../../src/base/process.mjs').RunOptions }[]} */
  const calls = [];
  return { calls, run: (argv, opts) => { calls.push({ argv, opts }); return inner(argv, opts); } };
}

/**
 * A runner whose every start resolves with `result`, except `--version`.
 * @param {Partial<import('../../src/base/process.mjs').RunResult>} result
 * @returns {import('../../src/base/process.mjs').Run}
 */
export function cannedRun(result) {
  return async (argv) => (argv.includes('--version') ? ok('tool 0.0.0-fake\n') : { code: 0, signal: null, stdout: '', stderr: '', ...result });
}

/**
 * A runner for a second Node program (`--eval`): it prints `stdout` with the result token of the call
 * in front of the line that `marked` names, and the other lines as they are. Other programs go to `fakeRun`.
 * @param {string} stdout
 * @param {number} [marked] index of the line that gets the token; the last line by default
 * @returns {import('../../src/base/process.mjs').Run}
 */
export function resultRun(stdout, marked) {
  return async (argv, opts) => {
    if (!argv.includes('--eval')) return fakeRun(argv, opts);
    const token = argv[argv.indexOf('--') + 1] ?? '';
    const lines = stdout.split('\n');
    const at = marked ?? lines.length - 1;
    return { code: 0, signal: null, stdout: lines.map((l, i) => (i === at ? token + l : l)).join('\n'), stderr: '' };
  };
}
