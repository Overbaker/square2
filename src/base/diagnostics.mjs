export const EXIT_OK = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_CANNOT_RUN = 2;

const CODE_PATTERN = /^[A-Z0-9-]+$/;

/**
 * Make text safe for a single diagnostic line: the backslash, control characters, the line and
 * paragraph separators and the direction characters (U+061C, U+200E, U+200F, U+202A to U+202E,
 * U+2066 to U+2069) are escaped.
 * @param {string} text
 * @returns {string}
 */
export function escapeLine(text) {
  if (typeof text !== 'string') throw new TypeError('escapeLine expects a string');
  return text.replace(/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (ch) => {
    switch (ch) {
      case '\\': return '\\\\';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\t': return '\\t';
      default: return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
    }
  });
}

/**
 * `[CODE] <head> — Instead: <instead>` on one line.
 * @param {string} code
 * @param {string} head
 * @param {string} instead
 * @returns {string}
 */
export function formatDiagnostic(code, head, instead) {
  if (!CODE_PATTERN.test(code)) throw new TypeError(`invalid diagnostic code: ${code}`);
  const h = escapeLine(head).trim() || '-';
  const i = escapeLine(instead).trim() || '-';
  return `[${code}] ${h} — Instead: ${i}`;
}

/** The tool cannot give a verdict (exit 2). */
export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string} instead
   */
  constructor(code, message, instead) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.instead = instead;
  }

  /** @returns {string} */
  get line() {
    return formatDiagnostic(this.code, this.message, this.instead);
  }
}

/**
 * `[<guardrail>] <path>[:<line>] <message> — Instead: <instead>` on one line.
 * @param {{ guardrail: string, path: string, line?: number | null, message: string, instead: string }} finding
 * @returns {string}
 */
export function formatFinding({ guardrail, path, line, message, instead }) {
  const g = escapeLine(String(guardrail)).replace(/[[\]]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')).trim() || '-';
  const loc = Number.isSafeInteger(line) && /** @type {number} */ (line) >= 1 ? `${path}:${line}` : String(path);
  const head = [escapeLine(loc).trim(), escapeLine(String(message)).trim()].filter((s) => s !== '').join(' ') || '-';
  const i = escapeLine(String(instead)).trim() || '-';
  return `[${g}] ${head} — Instead: ${i}`;
}

/**
 * Name a value of unknown type in a message without ever throwing: a text as JSON (or as it is
 * with `quote: false`), a number or a truth value as written, and any other value by a fixed word
 * for its kind.
 * @param {unknown} value
 * @param {{ quote?: boolean }} [opts]
 * @returns {string}
 */
export function valueText(value, { quote = true } = {}) {
  if (typeof value === 'string') return quote ? JSON.stringify(value) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return `${value}`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'bigint') return 'a big integer';
  return 'a symbol';
}
