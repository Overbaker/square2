import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve, win32 } from 'node:path';
import { ToolError } from './diagnostics.mjs';
import { looksSecret } from './secrets.mjs';

/** The most lines of a program's output that go out as notices. */
export const NOTICE_LINES = 20;

/** The most characters of one line of a program's output that a notice carries. */
export const NOTICE_WIDTH = 500;

/** What goes out instead of a line of a program that looks like a secret. */
export const SECRET_NOTICE = '[a line that looks like a secret is not shown]';

/** The notice of a program that printed nothing on either stream. */
export const PRINTED_NOTHING = 'it printed nothing';

/** A path and the label that is shown instead. @typedef {[string, string]} PathLabel */

const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const FRAME = /^\s+at (?:async )?(?:.+ \((?:.+:\d+:\d+|native|<anonymous>)\)|.+:\d+:\d+)$/;
const NODE_VERSION = /^Node\.js v\d/;
const LOCATION = /^(?:file:\/\/\S+|node:\S+|\/\S+|[A-Za-z]:\\\S+):\d+$/;
const POINTER = /^\s*\^+\s*$/;

/**
 * @param {string} path
 * @returns {string} the real path when it exists, else the absolute path
 */
export function realRoot(path) {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * The paths that lines do not show, longest first: the given labels first, then each root as `.`,
 * the temporary directory of the system as `<tmp>` and the home directory of the user as `~`; each
 * path as written and as its real path.
 * @param {readonly string[]} roots
 * @param {readonly PathLabel[]} [labels]
 * @returns {PathLabel[]}
 */
export function pathLabels(roots, labels = []) {
  return labelled([...labels, ...roots.map((root) => /** @type {PathLabel} */ ([root, '.'])), [tmpdir(), '<tmp>'], [homedir(), '~']]);
}

/**
 * The paths of a run that its own lines do not show, longest first: the given labels first, then
 * each root as `.`; each path as written and as its real path. Neither the temporary directory of
 * the system nor the home directory of the user is among them.
 * @param {readonly string[]} roots
 * @param {readonly PathLabel[]} [labels]
 * @returns {PathLabel[]}
 */
export function rootLabels(roots, labels = []) {
  return labelled([...labels, ...roots.map((root) => /** @type {PathLabel} */ ([root, '.']))]);
}

/**
 * @param {readonly PathLabel[]} wanted paths and labels; the first label of a path wins
 * @returns {PathLabel[]} each path as written and as its real path, longest first
 */
function labelled(wanted) {
  /** @type {PathLabel[]} */
  const pairs = [];
  for (const [path, label] of wanted) {
    if (typeof path !== 'string' || path === '') continue;
    for (const abs of [resolve(path), realRoot(path)]) {
      if (abs === '/' || abs === win32.parse(abs).root || pairs.some(([a]) => a === abs)) continue;
      pairs.push([abs, label]);
    }
  }
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

/**
 * The text with every path of `pairs` replaced by its label, where the path stands as a whole: after
 * the start, white space, a quote or a bracket, and before the end, a separator, white space, a
 * quote, a bracket or a full stop that ends the text or a sentence. A `file://` before the path is
 * replaced with it.
 * @param {string} text
 * @param {readonly PathLabel[]} pairs longest path first
 * @returns {string}
 */
export function withoutPaths(text, pairs) {
  let out = text;
  for (const [abs, label] of pairs) {
    const literal = abs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?:file://|(?<![^\\s"'\`(\\[=:,;<>]))${literal}(?=$|[/\\\\\\s"'\`)\\]:,;<>]|\\.(?:$|\\s))`, 'g'), label);
  }
  return out;
}

/**
 * @param {readonly string[]} lines
 * @returns {string[]} the lines without those that only locate a crash of Node: stack frames, the
 * line of the Node version, and the three lines that Node prints before the error (a location line,
 * then one source line, then the pointer line, next to each other)
 */
function withoutCrashLocators(lines) {
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = /** @type {string} */ (lines[i]);
    if (FRAME.test(line) || NODE_VERSION.test(line)) continue;
    if (LOCATION.test(line.trim()) && i + 2 < lines.length && POINTER.test(/** @type {string} */ (lines[i + 2]))) {
      i += 2;
      continue;
    }
    out.push(line);
  }
  return out;
}

/**
 * The last lines of a program's output as they may go out as notices: colour sequences removed
 * first, the lines that only locate a crash of Node left out, at most NOTICE_LINES non-empty lines,
 * each trimmed at its end, a fixed text for a line that looks like a secret, the paths replaced
 * (the roots by `.`, the given labels, the temporary directory by `<tmp>`, the home directory by
 * `~`), and cut at NOTICE_WIDTH characters with a mark. Control characters stay; they are escaped
 * where the notices are printed.
 * @param {string} text
 * @param {readonly string[]} roots
 * @param {readonly PathLabel[]} [labels]
 * @returns {string[]}
 */
export function noticeLines(text, roots, labels = []) {
  const all = text.split(/\r?\n/).map((l) => l.replace(CSI, ''));
  let kept = withoutCrashLocators(all).filter((l) => l.trim() !== '');
  if (kept.length === 0) kept = all.filter((l) => l.trim() !== '');
  const pairs = pathLabels(roots, labels);
  return kept.slice(-NOTICE_LINES).map((raw) => {
    const line = raw.trimEnd();
    if (looksSecret(line)) return SECRET_NOTICE;
    const chars = Array.from(withoutPaths(line, pairs));
    return chars.length > NOTICE_WIDTH ? `${chars.slice(0, NOTICE_WIDTH).join('')} [cut at ${NOTICE_WIDTH} characters]` : chars.join('');
  });
}

/** @type {WeakMap<Function, { group?: (lines: string[]) => void, labels?: readonly PathLabel[] }>} */
const sinks = new WeakMap();

/**
 * Mark a notice function: `group` takes the lines of one program at once, so that they stay
 * together and in their order; `labels` are paths that its notices show by a label.
 * @template {(line: string) => void} F
 * @param {F} notice
 * @param {{ group?: (lines: string[]) => void, labels?: readonly PathLabel[] }} how
 * @returns {F}
 */
export function noticeSink(notice, how) {
  sinks.set(notice, how);
  return notice;
}

/**
 * @param {(line: string) => void} notice
 * @returns {readonly PathLabel[]} the paths that the notices of this function show by a label
 */
export function noticeLabels(notice) {
  return (typeof notice === 'function' ? sinks.get(notice)?.labels : undefined) ?? [];
}

/**
 * Give lines that belong together as one group of notices.
 * @param {(line: string) => void} notice
 * @param {readonly string[]} lines
 */
export function noticeGroup(notice, lines) {
  if (lines.length === 0 || typeof notice !== 'function') return;
  const group = sinks.get(notice)?.group;
  if (group) group([...lines]);
  else for (const line of lines) notice(line);
}

/**
 * The notice lines of a program, each after the label: the lines of its standard error, else of its
 * standard output, else `it printed nothing`.
 * @param {string} label
 * @param {{ stdout?: string, stderr?: string }} output
 * @param {readonly string[]} roots
 * @param {readonly PathLabel[]} [labels]
 * @returns {string[]}
 */
export function programLines(label, output, roots, labels = []) {
  const errors = noticeLines(output.stderr ?? '', roots, labels);
  const lines = errors.length > 0 ? errors : noticeLines(output.stdout ?? '', roots, labels);
  return (lines.length > 0 ? lines : [PRINTED_NOTHING]).map((line) => `${label}: ${line}`);
}

/**
 * Give the last lines of a program as one group of notices, each after the label: the lines of its
 * standard error, else of its standard output, else `it printed nothing`.
 * @param {(line: string) => void} notice
 * @param {string} label
 * @param {{ stdout?: string, stderr?: string }} output
 * @param {readonly string[]} roots
 * @param {readonly PathLabel[]} [labels]
 */
export function noticeProgram(notice, label, output, roots, labels = []) {
  noticeGroup(notice, programLines(label, output, roots, [...noticeLabels(notice), ...labels]));
}

/**
 * @param {{ exitCode?: number | null, message: string }} err a GitError
 * @returns {string | null} the signal that stopped git, or null
 */
function gitSignal(err) {
  const m = /ended by (\S+)$/.exec(err.message);
  return m ? /** @type {string} */ (m[1]) : null;
}

/**
 * The `ToolError` of a failed git command, without the text that git printed; that text, and the
 * signal that stopped git, go out as one group of notices.
 * @param {{ exitCode?: number | null, stderr?: string, message: string }} err a GitError
 * @param {string} what what git was doing
 * @param {string} instead
 * @param {(line: string) => void} notice
 * @param {readonly string[]} roots
 * @returns {ToolError}
 */
export function gitFailure(err, what, instead, notice, roots) {
  noticeGit(notice, what, err, roots);
  const how = typeof err.exitCode === 'number' ? `it exited ${err.exitCode}` : 'it could not run or was stopped';
  return new ToolError('S2-TOOL', `git failed while ${what}: ${how}`, instead);
}

/**
 * Give what a failed git command printed, and the signal that stopped it, as one group of notices.
 * @param {(line: string) => void} notice
 * @param {string} what what git was doing
 * @param {{ exitCode?: number | null, stderr?: string, message: string }} err a GitError
 * @param {readonly string[]} roots
 */
export function noticeGit(notice, what, err, roots) {
  const label = `git (${what})`;
  const signal = gitSignal(err);
  const labels = noticeLabels(notice);
  const printed = noticeLines(err.stderr ?? '', roots, labels);
  /** @type {string[]} */
  const lines = [];
  if (signal !== null) lines.push(`it was stopped by ${signal}`);
  if (printed.length > 0) lines.push(...printed);
  else if (signal === null) lines.push(...noticeLines(err.message, roots, labels));
  noticeGroup(notice, (lines.length > 0 ? lines : [PRINTED_NOTHING]).map((line) => `${label}: ${line}`));
}

/**
 * @param {{ exitCode?: number | null, message: string }} err a GitError
 * @returns {string} a fixed text of the tool that names the git command and how it ended
 */
export function gitEnding(err) {
  const command = /^(git [a-z-]+(?: --[a-z-]+)*)/.exec(err.message)?.[1] ?? 'git';
  if (typeof err.exitCode === 'number') return `${command} exited ${err.exitCode}`;
  const signal = gitSignal(err);
  return signal !== null ? `${command} was stopped by ${signal}` : `${command} could not run`;
}
