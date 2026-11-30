/** Shapes of credentials that must never be published. */
export const SECRET_PATTERNS = Object.freeze([
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{60,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bASIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*["']?[A-Za-z0-9+/_\-]{24,}/i,
  /\bAccountKey=[A-Za-z0-9+/=]{40,}/,
]);

/** Prefixed credential shapes, also checked on joined neighbouring words (key=value and key-name shapes are not: prose would match). */
const WINDOW_PATTERNS = Object.freeze(SECRET_PATTERNS.filter((p) => !/password|AccountKey/.test(p.source)));

/** Shape-only patterns: checked on the text as written, never on its separator-free form (prose would match). */
const SHAPE_PATTERNS = Object.freeze([
  /(?<![A-Za-z0-9])[A-Za-z0-9]{84}(?![A-Za-z0-9])/,
]);

/**
 * The text as a secret check sees it: NFKC, then every control and format
 * character (Cc, Cf: zero-width and bidi marks, soft hyphen, BOM, word
 * joiners) removed; line breaks and tabs become spaces.
 * @param {string} text
 * @returns {string}
 */
export function normalizeForSecrets(text) {
  return text.normalize('NFKC').replace(/[\t\n\r\v\f]/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '');
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function looksSecret(text) {
  const norm = normalizeForSecrets(text);
  for (const t of new Set([text, norm])) {
    if (SECRET_PATTERNS.some((p) => p.test(t)) || SHAPE_PATTERNS.some((p) => p.test(t))) return true;
    for (const m of t.matchAll(/(?<![0-9A-Fa-f])[0-9a-f]{32}(?![0-9A-Fa-f])/g)) {
      const at = m.index ?? 0;
      const near = t.slice(Math.max(0, at - 40), at) + t.slice(at + 32, at + 72);
      if (/key|secret|token|api/i.test(near)) return true;
    }
  }
  // a prefixed credential split into up to four pieces by spaces, dashes, dots or colons is still one
  const words = norm.split(/\s+/).filter((w) => w !== '');
  for (let i = 0; i < words.length; i++) {
    const joined = words.slice(i, i + 4).join('');
    if (WINDOW_PATTERNS.some((p) => p.test(joined) || p.test(joined.replace(/[-.:/]+/g, '')))) return true;
  }
  return false;
}
