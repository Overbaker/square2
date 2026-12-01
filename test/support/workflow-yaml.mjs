// The minimal YAML reader of test/cli/workflows.test.mjs, for the tests of square²'s own CI.

/**
 * Minimal YAML reader for the subset these workflows use: block maps and
 * lists, `- key: v` list items, block scalars (`|`, `>-`), `[a, b]` and `{}`
 * flow values, quoted and plain scalars, comments.
 * @param {string} src
 * @returns {any}
 */
export function parseYaml(src) {
  const lines = src.split('\n');
  let i = 0;
  const indentOf = (/** @type {string} */ l) => l.length - l.trimStart().length;
  /** @param {string} l */
  const uncomment = (l) => {
    let q = '';
    for (let k = 0; k < l.length; k++) {
      const c = l[k];
      if (q) {
        if (c === q) q = '';
      } else if (c === '"' || c === "'") q = c;
      else if (c === '#' && (k === 0 || /\s/.test(l[k - 1]))) return l.slice(0, k).trimEnd();
    }
    return l.trimEnd();
  };
  const skip = () => {
    while (i < lines.length && uncomment(lines[i]).trim() === '') i++;
  };
  /** @param {string} v */
  const scalar = (v) => {
    const t = v.trim();
    if (t === '{}') return {};
    if (t === '[]') return [];
    if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1).split(',').map((x) => scalar(x));
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
    if (t === 'true' || t === 'false') return t === 'true';
    if (/^-?\d+$/.test(t)) return Number(t);
    return t;
  };
  /** @param {number} ind */
  const block = (ind) => {
    /** @type {string[]} */
    const out = [];
    let base = -1;
    while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > ind)) {
      if (lines[i].trim() !== '' && base < 0) base = indentOf(lines[i]);
      out.push(lines[i].trim() === '' ? '' : lines[i].slice(base));
      i++;
    }
    return out.join('\n').replace(/\n*$/, '\n');
  };
  /** @param {number} ind @returns {any} */
  const node = (ind) => {
    skip();
    if (i >= lines.length) return null;
    const t = uncomment(lines[i]).trim();
    return t === '-' || t.startsWith('- ') ? list(ind) : map(ind);
  };
  /** @param {number} ind */
  const map = (ind) => {
    /** @type {Record<string, any>} */
    const out = {};
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== ind) return out;
      const text = uncomment(lines[i]).trim();
      if (text.startsWith('- ')) return out;
      const m = /^("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*))?$/.exec(text);
      if (!m) throw new Error(`line ${i + 1}: cannot parse ${JSON.stringify(text)}`);
      const key = /** @type {string} */ (scalar(m[1]));
      const rest = (m[2] ?? '').trim();
      i++;
      if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
        const b = block(ind);
        out[key] = rest.startsWith('>') ? b.replace(/\n(?!$)/g, ' ').trim() : b;
      } else if (rest === '') {
        skip();
        out[key] = i < lines.length && indentOf(lines[i]) > ind ? node(indentOf(lines[i])) : null;
      } else out[key] = scalar(rest);
    }
  };
  /** @param {number} ind */
  const list = (ind) => {
    /** @type {any[]} */
    const out = [];
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== ind) return out;
      const text = uncomment(lines[i]).trim();
      if (!(text === '-' || text.startsWith('- '))) return out;
      const content = text.slice(1).trim();
      if (content === '') {
        i++;
        skip();
        out.push(node(indentOf(lines[i])));
      } else if (/^("[^"]*"|'[^']*'|[^'"{[][^:]*?):(\s|$)/.test(content)) {
        lines[i] = ' '.repeat(ind + 2) + content;
        out.push(map(ind + 2));
      } else {
        out.push(scalar(content));
        i++;
      }
    }
  };
  return node(0);
}
