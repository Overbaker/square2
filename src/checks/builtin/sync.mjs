import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { compareStrings } from '../../base/canonical-json.mjs';
import { formatFinding, ToolError } from '../../base/diagnostics.mjs';
import { GitError, isRegularFile, listIndex } from '../../base/git.mjs';
import { matchAny } from '../../base/glob.mjs';
import { trackedProblem } from '../../model/proof.mjs';
import { readLeadingLines, SCAN_LIMIT } from './generated.mjs';

/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../model/load.mjs').Model} Model */
/** @typedef {import('../../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../../model/architecture.mjs').Architecture} Architecture */

/**
 * @typedef {object} Block
 * @property {string} file
 * @property {string} id
 * @property {number} begin 1-based line of the begin marker
 * @property {number} end 1-based line of the end marker
 */

export const SYNC_ID = 'ARCH-SYNC';

export const ENFORCEMENT_BLOCK = 'enforcement';

const MANIFEST = '.square2/architecture.json';

const BLOCK_ID = /^[a-z0-9]+(?:[-.:][a-z0-9]+)*$/;

/**
 * @param {string} line
 * @param {string} marker
 * @returns {string | null} the text after the marker when the line is a marker line, else null
 */
function markerArgument(line, marker) {
  const text = line.trim().replace(/^(?:<!--|#|\/\/|\/\*)\s*/, '').replace(/\s*(?:-->|\*\/)$/, '');
  if (text !== marker && !text.startsWith(`${marker} `)) return null;
  return text.slice(marker.length).trim();
}

/**
 * @param {string} path
 * @param {number | undefined} line
 * @param {string} subject
 * @param {string} message
 * @param {string} instead
 * @returns {RawFinding}
 */
function finding(path, line, subject, message, instead) {
  return line === undefined
    ? { guardrail: SYNC_ID, path, subject, message, instead }
    : { guardrail: SYNC_ID, path, line, subject, message, instead };
}

/**
 * Marked blocks of the listed text files, and every malformed marker.
 * @param {string} root
 * @param {Architecture['generated_marker']} marker
 * @param {readonly string[]} files
 * @returns {{ blocks: Block[], findings: RawFinding[] }}
 */
export function findBlocks(root, marker, files) {
  const { block_begin: begin, block_end: end, exclude } = marker;
  /** @type {Block[]} */
  const blocks = [];
  /** @type {RawFinding[]} */
  const findings = [];
  for (const file of files) {
    if (matchAny(file, exclude)) continue;
    if (!isRegularFile(join(root, file), root)) continue;
    let scan;
    try {
      scan = readLeadingLines(join(root, file), Infinity);
    } catch (err) {
      if (!isOsError(err)) throw err;
      const code = err.code;
      throw new ToolError('S2-TOOL', `cannot read ${file} to look for block markers (${code})`, 'make the file readable, or exclude it in generated_marker.exclude');
    }
    if (!scan) continue;
    if (!scan.complete) {
      findings.push(finding(file, undefined, 'block-marker scan exceeds the byte limit', `exceeds the ${SCAN_LIMIT}-byte block-marker scan limit`, 'split the file or declare it in generated_marker.exclude'));
      continue;
    }
    const { text } = scan;
    if (!text.includes(begin) && !text.includes(end)) continue;
    /** @type {{ id: string, line: number } | null} */
    let open = null;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = /** @type {string} */ (lines[index]);
      const lineNo = index + 1;
      const opened = markerArgument(line, begin);
      const closed = opened === null ? markerArgument(line, end) : null;
      const id = opened ?? closed;
      if (id === null) continue;
      if (!BLOCK_ID.test(id)) {
        findings.push(finding(file, lineNo, `block marker with the malformed id ${JSON.stringify(id)}`, `has a block marker with the id "${id}", which is not a lower-case id`, 'use a lower-case id such as enforcement (letters, digits, - . :)'));
        continue;
      }
      if (opened !== null) {
        if (open) findings.push(finding(file, lineNo, `block ${id} opens inside block ${open.id}`, `opens block ${id} inside block ${open.id}`, `close block ${open.id} first`));
        open = { id, line: lineNo };
      } else {
        if (!open || open.id !== id) findings.push(finding(file, lineNo, `block ${id} closes without being open`, `closes block ${id}, which is not open`, `match it with "${begin} ${id}" or remove it`));
        else blocks.push({ file, id, begin: open.line, end: lineNo });
        open = null;
      }
    }
    const left = /** @type {{ id: string, line: number } | null} */ (open);
    if (left) findings.push(finding(file, left.line, `block ${left.id} is never closed`, `opens block ${left.id}, which is never closed`, `add "${end} ${left.id}"`));
  }
  return { blocks, findings };
}

/**
 * The interior of the one block `id` in a file: from the byte after the begin marker's line end to
 * the first byte of the end marker's line, with the begin marker's line end. Lines end at LF; a CR
 * before it belongs to the line end.
 * @param {Buffer} bytes
 * @param {string} begin
 * @param {string} end
 * @param {string} id
 * @returns {{ from: number, to: number, eol: string } | null} null unless the file has exactly one begin and one end marker of the id, in that order
 */
function blockRange(bytes, begin, end, id) {
  /** @type {{ next: number, eol: string }[]} */
  const opens = [];
  /** @type {number[]} */
  const closes = [];
  for (let start = 0; start < bytes.length;) {
    const lf = bytes.indexOf(0x0a, start);
    const next = lf < 0 ? bytes.length : lf + 1;
    const line = bytes.subarray(start, lf < 0 ? bytes.length : lf).toString('utf8');
    if (markerArgument(line, begin) === id) opens.push({ next, eol: lf < 0 ? '' : line.endsWith('\r') ? '\r\n' : '\n' });
    else if (markerArgument(line, end) === id) closes.push(start);
    start = next;
  }
  const open = opens[0];
  const close = closes[0];
  if (opens.length !== 1 || closes.length !== 1 || !open || close === undefined || open.eol === '' || close < open.next) return null;
  return { from: open.next, to: close, eol: open.eol };
}

/**
 * Replace the interior of the one block `id` with `rows`, each ending with the begin marker's line
 * end; every byte outside the interior stays as it is.
 * @param {Buffer} bytes
 * @param {string} begin
 * @param {string} end
 * @param {string} id
 * @param {readonly string[]} rows
 * @returns {{ bytes: Buffer, changed: boolean } | null} null unless the file has exactly one such block
 */
export function replaceBlock(bytes, begin, end, id, rows) {
  const range = blockRange(bytes, begin, end, id);
  if (!range) return null;
  const block = Buffer.from(rows.map((row) => row + range.eol).join(''), 'utf8');
  if (bytes.subarray(range.from, range.to).equals(block)) return { bytes, changed: false };
  return { bytes: Buffer.concat([bytes.subarray(0, range.from), block, bytes.subarray(range.to)]), changed: true };
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** @param {string} text */
function cell(text) {
  return text.replaceAll('|', '\\|');
}

/**
 * A code span whose backtick run is one longer than the longest run inside the text, with a space
 * on each side when the text starts or ends with a backtick, or starts and ends with a space.
 * @param {string} text
 * @returns {string}
 */
export function codeSpan(text) {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text[i] === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  const fence = '`'.repeat(longest + 1);
  const spaced = text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '';
  const pad = text.startsWith('`') || text.endsWith('`') || spaced ? ' ' : '';
  return `${fence}${pad}${cell(text)}${pad}${fence}`;
}

/**
 * @param {Guardrail} g
 * @param {string} field
 * @param {string} text
 * @returns {string} the text, when it is one line
 */
function oneLine(g, field, text) {
  if (LINE_BREAK.test(text)) throw new ToolError('S2-MODEL', `guardrail ${g.id}: ${field} holds a line break, so the enforcement block cannot show it`, `write ${field} of guardrail ${g.id} on one line`);
  return text;
}

/**
 * @param {Model} model
 * @param {Guardrail} g
 * @returns {string} the cell of the command that checks the guardrail
 */
function commandCell(model, g) {
  if (g.id === 'ARCH-POLICY') return codeSpan('square2 judge');
  if (g.kind === 'external') {
    const command = /** @type {{ command?: unknown } | undefined} */ (g.check)?.command;
    return typeof command === 'string' ? codeSpan(oneLine(g, 'check.command', command)) : 'no command';
  }
  return codeSpan(oneLine(g, 'policy.commands.check', String(model.policy.commands?.check ?? 'square2 check')));
}

/**
 * The rows of the enforcement block: the header, then every guardrail in enforce, then every one
 * in observe, each group sorted by id. A text with a line break is `[S2-MODEL]`.
 * @param {Model} model
 * @returns {string[]}
 */
export function enforcementRows(model) {
  const rows = ['| Guardrail | State | Law | Checked by |', '| --- | --- | --- | --- |'];
  for (const state of ['enforce', 'observe']) {
    const group = model.guardrails.filter((g) => g.state === state).sort((a, b) => compareStrings(a.id, b.id));
    for (const g of group) rows.push(`| ${codeSpan(oneLine(g, 'id', g.id))} | ${state} | ${cell(oneLine(g, 'law', g.law))} | ${commandCell(model, g)} |`);
  }
  return rows;
}

/**
 * @param {Model} model
 * @returns {string}
 */
function generateCommand(model) {
  return String(model.policy.commands?.generate ?? 'square2 generate');
}

/**
 * The marker findings of the listed files, and the enforcement block of policy.enforcement_file
 * compared with a fresh one. `fresh` is the file with a fresh block when it differs.
 * @param {string} root
 * @param {Model} model
 * @param {readonly string[]} files
 * @returns {Promise<{ findings: RawFinding[], fresh: { abs: string, bytes: Buffer } | null }>}
 */
async function syncState(root, model, files) {
  const arch = model.architecture;
  if (!arch) throw new ToolError('S2-MODEL', `${MANIFEST} is missing, and guardrail ${SYNC_ID} needs it`, `add ${MANIFEST}, or move guardrail ${SYNC_ID} out of observe and enforce`);
  const target = /** @type {string | null | undefined} */ (model.policy.enforcement_file) ?? null;
  const { block_begin: begin, block_end: end } = arch.generated_marker;
  const { blocks, findings } = findBlocks(root, arch.generated_marker, files);
  for (const b of blocks) {
    if (b.file !== target || b.id !== ENFORCEMENT_BLOCK) {
      findings.push(finding(b.file, b.begin, `block ${b.id} has no generator`, `marks block ${b.id}, but no block generator exists`, target ? `remove the markers; only the enforcement block of ${target} is generated` : 'remove the markers, or declare policy.enforcement_file for an enforcement block'));
    }
  }
  if (!target) return { findings, fresh: null };
  let index;
  try {
    index = await listIndex(root);
  } catch (err) {
    if (err instanceof GitError) throw new ToolError('S2-TOOL', `git failed while checking the enforcement block: ${err.message}`, 'make sure git works in this repository and run again');
    throw err;
  }
  const problem = trackedProblem(root, index, target);
  if (problem) {
    findings.push(finding(target, undefined, 'enforcement_file is no tracked regular file', `is policy.enforcement_file and ${problem}`, 'name a tracked regular file in policy.enforcement_file'));
    return { findings, fresh: null };
  }
  if (findings.some((f) => f.path === target)) return { findings, fresh: null };
  const abs = join(root, target);
  let bytes;
  try {
    bytes = readFileSync(abs);
  } catch (err) {
    if (!isOsError(err)) throw err;
    const code = err.code;
    throw new ToolError('S2-TOOL', `cannot read ${target} (${code})`, 'make the file readable');
  }
  const result = replaceBlock(bytes, begin, end, ENFORCEMENT_BLOCK, enforcementRows(model));
  if (!result) {
    findings.push(finding(target, undefined, 'enforcement block is not one pair of markers', 'needs exactly one enforcement block, its begin marker before its end marker', `mark the generated part of ${target} with one "${begin} ${ENFORCEMENT_BLOCK}" and one "${end} ${ENFORCEMENT_BLOCK}" line`));
    return { findings, fresh: null };
  }
  return { findings, fresh: result.changed ? { abs, bytes: result.bytes } : null };
}

/**
 * @param {unknown} err
 * @returns {err is NodeJS.ErrnoException & { code: string, errno: number }} whether it is an error of the operating system
 */
function isOsError(err) {
  return err instanceof Error && typeof (/** @type {any} */ (err).errno) === 'number' && typeof (/** @type {any} */ (err).code) === 'string';
}

/**
 * Put new bytes in place of a file: write a new file beside it with the mode of the old one, then
 * rename it over the old one. On a failure the new file is removed and the old one is untouched;
 * an error of the operating system is `[S2-TOOL]`.
 * @param {string} abs
 * @param {Buffer} bytes
 * @param {string} shown the repository path, for the message
 */
function replaceFile(abs, bytes, shown) {
  const temp = join(dirname(abs), `.${basename(abs)}.${randomBytes(8).toString('hex')}.tmp`);
  /** @type {number | null} */
  let fd = null;
  let created = false;
  try {
    const mode = statSync(abs).mode & 0o7777;
    fd = openSync(temp, 'wx', mode);
    created = true;
    writeFileSync(fd, bytes);
    closeSync(fd);
    fd = null;
    chmodSync(temp, mode);
    renameSync(temp, abs);
    created = false;
  } catch (err) {
    if (fd !== null) closeSync(fd);
    if (created) rmSync(temp, { force: true });
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot write ${shown} (${err.code})`, 'make the enforcement file and its directory writable and run again');
  }
}

/**
 * Write the enforcement block of policy.enforcement_file when it differs from a fresh one. Only
 * the bytes between the two marker lines change; a marker problem of that file stops the write.
 * @param {{ root: string, model: Model, files: readonly string[] }} args
 * @returns {Promise<{ changed: boolean, problems: string[] }>} problems: one finding line each
 */
export async function writeEnforcementBlock({ root, model, files }) {
  root = resolve(root);
  if (!model.architecture && !model.policy.enforcement_file) return { changed: false, problems: [] };
  const { findings, fresh } = await syncState(root, model, files);
  const problems = findings.map((f) => formatFinding({ ...f, message: f.message ?? '', instead: f.instead ?? '' }));
  if (fresh) replaceFile(fresh.abs, fresh.bytes, String(model.policy.enforcement_file));
  return { changed: fresh !== null, problems };
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'sync',
  fixtures: false,
  async check(ctx) {
    if (!ctx.guardrails.some((g) => g.id === SYNC_ID)) return { findings: [], version: 'builtin', unknown: [] };
    const { findings, fresh } = await syncState(ctx.root, ctx.model, await ctx.files());
    const target = /** @type {string} */ (ctx.model.policy.enforcement_file);
    if (fresh) findings.push(finding(target, undefined, 'enforcement block is stale', 'has a stale enforcement block', `regenerate it with ${generateCommand(ctx.model)}`));
    return { findings, version: 'builtin', unknown: [] };
  },
};
