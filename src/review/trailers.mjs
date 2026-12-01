import { validChangeId } from './group.mjs';
import { REDACTED, commitTextSecret } from './render.mjs';

/**
 * @typedef {{ key: string, value: string }} Trailer
 */

const TRAILER = /^([A-Za-z0-9][A-Za-z0-9-]*)\s*:\s*(.+)$/;

/** The one trailer that is always kept besides the configured author, change-id and provenance trailers. */
export const FIXES_COMMIT = 'Fixes-Commit';

/**
 * Trailers of a commit message: the lines of its last paragraph that look
 * like `Key: value` (git's own rule needs at least one trailer line; other
 * lines in that paragraph are ignored).
 * @param {string} message
 * @returns {Trailer[]}
 */
export function parseTrailers(message) {
  const paragraphs = message.replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
  if (paragraphs.length < 2) return [];
  const last = paragraphs[paragraphs.length - 1].split('\n');
  /** @type {Trailer[]} */
  const out = [];
  for (const line of last) {
    const m = TRAILER.exec(line.trim());
    if (m) out.push({ key: m[1], value: m[2].trim() });
  }
  return out;
}

/**
 * `Co-Authored-By` values (key compared case-insensitively).
 * @param {string} message
 * @returns {string[]}
 */
export function coAuthors(message) {
  return parseTrailers(message).filter((t) => t.key.toLowerCase() === 'co-authored-by').map((t) => t.value);
}

/**
 * The trailers whose key (case-insensitively) is allow-listed, plus `Fixes-Commit`.
 * @param {Trailer[]} trailers
 * @param {readonly string[]} allowed
 * @returns {Trailer[]}
 */
export function allowedTrailers(trailers, allowed) {
  const keys = new Set([...allowed, FIXES_COMMIT].map((k) => k.toLowerCase()));
  return trailers.filter((t) => keys.has(t.key.toLowerCase()));
}

/**
 * Trailers as they may be stored or shown: allow-listed, change-id trailers
 * only with a valid change id, secret-shaped values replaced by `<redacted>`.
 * @param {Trailer[]} trailers
 * @param {readonly string[]} allowed
 * @param {readonly string[]} [changeIds] the change-id trailer keys
 * @returns {Trailer[]}
 */
export function safeTrailers(trailers, allowed, changeIds = []) {
  const ids = new Set(changeIds.map((k) => k.toLowerCase()));
  return allowedTrailers(trailers, allowed)
    .filter((t) => !ids.has(t.key.toLowerCase()) || validChangeId(t.value))
    .map((t) => ({ key: t.key, value: t.value === REDACTED || commitTextSecret(t.value, t.key) ? REDACTED : t.value.replace(/\r/g, '') }));
}

/**
 * A commit message whose trailer values that look like secrets are replaced
 * by `<redacted>` (what the prepare context may store).
 * @param {string} message
 * @returns {string}
 */
export function redactTrailerValues(message) {
  const text = message.replace(/\r/g, '');
  const at = text.search(/\n\s*\n(?![\s\S]*\n\s*\n)/);
  if (at < 0) return text;
  const head = text.slice(0, at);
  const tail = text.slice(at).replace(/^([ \t]*)([A-Za-z0-9][A-Za-z0-9-]*)([ \t]*:[ \t]*)(.+)$/gm, (m, ind, key, sep, value) => (commitTextSecret(value.trim(), key) ? `${ind}${key}${sep}${REDACTED}` : m));
  return head + tail;
}
