import { Buffer } from 'node:buffer';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../base/diagnostics.mjs';
import { isRegularFile } from '../../base/git.mjs';
import { matchAny } from '../../base/glob.mjs';

/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../model/architecture.mjs').Architecture} Architecture */

export const GENERATED_ID = 'ARCH-GENERATED';

const MANIFEST = '.square2/architecture.json';

/** The most bytes read to find a file's first lines; a file that needs more is reported, never passed. */
export const SCAN_LIMIT = 16 * 1024 * 1024;

/**
 * The first `lines` lines of a file, read in chunks up to SCAN_LIMIT.
 * @param {string} abs
 * @param {number} lines
 * @returns {{ text: string, complete: boolean } | null} null for binary content
 */
export function readLeadingLines(abs, lines) {
  const fd = openSync(abs, 'r');
  try {
    /** @type {Buffer[]} */
    const chunks = [];
    let newlines = 0;
    let total = 0;
    const chunk = Buffer.alloc(64 * 1024);
    while (newlines < lines && total < SCAN_LIMIT) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, SCAN_LIMIT - total), total);
      if (n === 0) break;
      const part = Buffer.from(chunk.subarray(0, n));
      if (part.includes(0)) return null;
      chunks.push(part);
      total += n;
      for (const byte of part) if (byte === 0x0a) newlines++;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return { text, complete: newlines >= lines || total >= fstatSync(fd).size };
  } finally {
    closeSync(fd);
  }
}

/**
 * The 1-based line of the generated-file header, or 0. Only patterns whose comment syntax
 * applies to the file are tried.
 * @param {string} text
 * @param {Architecture['generated_marker']} marker
 * @param {string} path
 * @returns {number}
 */
export function headerLine(text, marker, path) {
  const patterns = marker.patterns.filter((p) => matchAny(path, p.files)).map((p) => new RegExp(p.regex, 'i'));
  if (patterns.length === 0) return 0;
  return text.split(/\r?\n/).slice(0, marker.lines).findIndex((line) => patterns.some((re) => re.test(line))) + 1;
}

/**
 * Every listed file that says it is generated (a header in its first lines, or a generated file
 * name) is a registry output. Vendored zones and the excludes of generated_marker are skipped; a
 * file that no header pattern names, a symbolic link and a file below one are not read.
 * @param {string} root
 * @param {Architecture} m
 * @param {readonly string[]} files
 * @returns {RawFinding[]}
 */
function checkGenerated(root, m, files) {
  /** @type {RawFinding[]} */
  const out = [];
  const marker = m.generated_marker;
  const claimed = m.registries.flatMap((r) => r.outputs);
  const skipped = [...marker.exclude, ...m.zones.filter((z) => z.role === 'vendored').flatMap((z) => z.paths)];
  const instead = `declare its generator as a registry with this file in its outputs in ${MANIFEST}, put it in a vendored zone if it is copied from elsewhere, or remove the header if it is written by hand`;
  for (const file of files) {
    if (matchAny(file, skipped) || matchAny(file, claimed)) continue;
    if (matchAny(file, marker.names)) {
      out.push({ guardrail: GENERATED_ID, path: file, subject: 'generated file name without a registry', message: 'has a generated file name, but no registry claims the file', instead });
      continue;
    }
    if (!marker.patterns.some((p) => matchAny(file, p.files))) continue;
    const abs = join(root, file);
    if (!isRegularFile(abs, root)) continue;
    let head;
    try {
      head = readLeadingLines(abs, marker.lines);
    } catch (err) {
      const code = /** @type {any} */ (err)?.code ?? (err instanceof Error ? err.message : String(err));
      throw new ToolError('S2-TOOL', `cannot read ${file} to look for a generated-file header (${code})`, 'make the file readable, or exclude it in generated_marker.exclude');
    }
    if (head === null) continue;
    if (!head.complete) {
      out.push({ guardrail: GENERATED_ID, path: file, subject: 'generated-file header scan exceeds the byte limit', message: `needs more than ${SCAN_LIMIT} bytes for its first ${marker.lines} lines, so its header cannot be judged`, instead: 'shorten the first lines, or exclude the file in generated_marker.exclude' });
      continue;
    }
    const line = headerLine(head.text, marker, file);
    if (line > 0) out.push({ guardrail: GENERATED_ID, path: file, line, subject: 'generated-file header without a registry', message: 'carries a generated-file header, but no registry claims the file', instead });
  }
  return out;
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'generated',
  fixtures: false,
  async check(ctx) {
    if (!ctx.guardrails.some((g) => g.id === GENERATED_ID)) return { findings: [], version: 'builtin', unknown: [] };
    const m = ctx.model.architecture;
    if (!m) throw new ToolError('S2-MODEL', `${MANIFEST} is missing, and guardrail ${GENERATED_ID} needs it`, `add ${MANIFEST}, or move guardrail ${GENERATED_ID} out of observe and enforce`);
    return { findings: checkGenerated(ctx.root, m, await ctx.files()), version: 'builtin', unknown: [] };
  },
};
