import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { absoluteContext, absoluteTargets, engineFailed, engineMissing, excludesOf, newToken, noticeProgram, readSource, ruleSelector, start, tokenLine } from '../engine-util.mjs';

/**
 * @typedef {object} Comment
 * @property {string} text content without its delimiters
 * @property {number} line 1-based line where the comment starts
 * @property {number} pos offset of the comment in the source
 * @property {number} end offset just after the comment
 * @property {'line' | 'block'} kind
 * @property {string} tsLine what tsc matches: `//…` for line comments; for block comments the
 *   whole comment when single-line, else its last line (from after the last line break through the closing delimiter)
 * @property {boolean} leading no code token precedes it in the file
 * @property {boolean} [ownLine] Python: no code before it on its line
 * @typedef {{ name: string, codes: string[], rest: string, line?: number }} Directive
 * @typedef {{ subject: string, line: number, hasReason: boolean }} Suppression
 * @typedef {any} TypeScriptApi the repository's `typescript` module (5.x JS API)
 */

const JS_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const PY_EXT = /\.(?:py|pyi)$/;

/**
 * @param {TypeScriptApi} ts
 * @param {string} path
 * @returns {number}
 */
function scriptKind(ts, path) {
  if (/\.tsx$/.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(path)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Comments of a JS/TS source as TypeScript sees them: every leading and
 * trailing comment range of every token, skipping JSX text and JSDoc nodes,
 * from a real parse (so regexes, templates and JSX never confuse it).
 * @param {TypeScriptApi} ts
 * @param {string} path
 * @param {string} src
 * @returns {{ comments: Comment[], sourceFile: any }}
 */
export function tsComments(ts, path, src) {
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, false, scriptKind(ts, path));
  /** @type {Map<number, { pos: number, end: number, kind: number }>} */
  const ranges = new Map();
  let firstCode = src.length;
  const jsx = new Set([ts.SyntaxKind.JsxText, ts.SyntaxKind.JsxTextAllWhiteSpaces]);
  /** @param {{ pos: number, end: number, kind: number }[] | undefined} list */
  const add = (list) => { for (const r of list ?? []) if (!ranges.has(r.pos)) ranges.set(r.pos, r); };
  /** @param {any} node */
  const isJsDoc = (node) => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
  /** @param {any} node */
  const visit = (node) => {
    if (isJsDoc(node)) return;
    const children = node.getChildren(sf).filter((/** @type {any} */ c) => !isJsDoc(c));
    if (children.length > 0) {
      for (const c of children) visit(c);
      return;
    }
    if (jsx.has(node.kind)) return;
    if (node.kind !== ts.SyntaxKind.EndOfFileToken) firstCode = Math.min(firstCode, node.getStart(sf));
    add(ts.getLeadingCommentRanges(src, node.getFullStart()));
    add(ts.getTrailingCommentRanges(src, node.getEnd()));
  };
  visit(sf);
  /** @type {Comment[]} */
  const comments = [...ranges.values()]
    .sort((a, b) => a.pos - b.pos)
    .map((r) => {
      const raw = src.slice(r.pos, r.end);
      const block = r.kind === ts.SyntaxKind.MultiLineCommentTrivia;
      const lastBreak = raw.lastIndexOf('\n');
      return {
        text: block ? raw.slice(2, raw.endsWith('*/') ? -2 : undefined) : raw.slice(2),
        line: sf.getLineAndCharacterOfPosition(r.pos).line + 1,
        pos: r.pos,
        end: r.end,
        kind: block ? 'block' : 'line',
        tsLine: block && lastBreak >= 0 ? raw.slice(lastBreak + 1) : raw,
        leading: r.pos < firstCode,
      };
    });
  return { comments, sourceFile: sf };
}

/**
 * Comments of a Python source, skipping all string forms (prefixes,
 * triple-quoted strings and docstrings, raw strings, backslash-newlines).
 * @param {string} src
 * @returns {Comment[]}
 */
export function pyComments(src) {
  /** @type {Comment[]} */
  const out = [];
  let i = 0;
  let line = 1;
  let sawCode = false;
  let lineHasCode = false;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { line++; i++; lineHasCode = false; continue; }
    if (ch === '#') {
      let j = i + 1;
      while (j < n && src[j] !== '\n') j++;
      out.push({ text: src.slice(i + 1, j), line, pos: i, end: j, kind: 'line', tsLine: '', leading: !sawCode, ownLine: !lineHasCode });
      i = j;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\n') { line++; i += 2; continue; }
    if (!/\s/.test(ch)) { sawCode = true; lineHasCode = true; }
    if (ch === '"' || ch === "'") {
      const triple = src.slice(i, i + 3) === ch.repeat(3);
      let j = i + (triple ? 3 : 1);
      while (j < n) {
        if (src[j] === '\\') {
          if (src[j + 1] === '\n') line++;
          else if (src[j + 1] === '\r' && src[j + 2] === '\n') { line++; j++; }
          j += 2;
          continue;
        }
        if (src[j] === '\n') {
          if (!triple) break;
          line++;
        }
        if (triple ? src.slice(j, j + 3) === ch.repeat(3) : src[j] === ch) { j += triple ? 3 : 1; break; }
        j++;
      }
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * Split `a, b c` style code lists until a reason separator.
 * @param {string} text
 * @returns {{ codes: string[], rest: string }}
 */
function eslintCodes(text) {
  /** @type {string[]} */
  const codes = [];
  let rest = text;
  for (;;) {
    const m = /^[\s,]*([^\s,]+)/.exec(rest);
    if (!m) break;
    let tok = m[1];
    if (tok === '-' || tok.startsWith('--') || /^because$/i.test(tok) || tok.startsWith(':') || tok === '*/' || tok.startsWith('@ts-')) break;
    rest = rest.slice(m[0].length);
    if (tok.endsWith(':')) {
      tok = tok.slice(0, -1);
      rest = ':' + rest;
      if (tok !== '') codes.push(tok);
      break;
    }
    codes.push(tok);
  }
  return { codes, rest };
}

const PY_CODES = /^\s*:\s*([A-Z]+[0-9]+(?:\s*,\s*[A-Z]+[0-9]+)*)/;
const TS_LINE = /^\/\/\/?\s*@(ts-expect-error|ts-ignore)/;
const TS_BLOCK = /^\s*(?:\/|\*)*\s*@(ts-expect-error|ts-ignore)/;
const TS_NOCHECK = /^\/\/\/?\s*@ts-nocheck/;

/**
 * Text after a TS directive marker in a comment (its reason, if any).
 * @param {Comment} c
 * @param {string} name
 * @returns {string}
 */
function afterMarker(c, name) {
  const i = c.tsLine.indexOf(name);
  const rest = i >= 0 ? c.tsLine.slice(i + name.length).replace(/^[a-z-]*/, '') : '';
  return c.kind === 'block' ? rest.replace(/\*\/\s*$/, '') : rest;
}

/**
 * TypeScript directives per comment, as the repository's own TypeScript
 * records them while parsing (`commentDirectives`, `checkJsDirective`), so
 * the answer matches that tsc version exactly. Falls back to the documented
 * rules when those fields are absent.
 * @param {any} sf
 * @param {Comment[]} comments
 * @returns {Map<Comment, Directive[]>}
 */
function tsDirectives(sf, comments) {
  /** @type {Map<Comment, Directive[]>} */
  const out = new Map();
  /** @param {number} pos */
  const owner = (pos) => comments.find((c) => c.pos <= pos && pos < c.end);
  /** @param {Comment} c @param {Directive} d */
  const push = (c, d) => out.set(c, [...(out.get(c) ?? []), d]);
  const native = Array.isArray(sf.commentDirectives);
  if (native) {
    for (const d of sf.commentDirectives) {
      const c = owner(d.range.pos);
      if (!c) continue;
      const name = d.type === 0 ? '@ts-expect-error' : '@ts-ignore';
      push(c, { name, codes: [], rest: afterMarker(c, name), line: sf.getLineAndCharacterOfPosition(d.range.pos).line + 1 });
    }
    const nocheck = sf.checkJsDirective;
    if (nocheck && nocheck.enabled === false) {
      const c = owner(nocheck.pos);
      if (c) push(c, { name: '@ts-nocheck', codes: [], rest: afterMarker(c, '@ts-nocheck') });
    }
    return out;
  }
  for (const c of comments) {
    const m = (c.kind === 'line' ? TS_LINE : TS_BLOCK).exec(c.tsLine);
    if (m) push(c, { name: `@${m[1]}`, codes: [], rest: afterMarker(c, `@${m[1]}`) });
    else if (c.kind === 'line' && c.leading && TS_NOCHECK.test(c.tsLine)) push(c, { name: '@ts-nocheck', codes: [], rest: afterMarker(c, '@ts-nocheck') });
  }
  return out;
}

/**
 * ESLint, Oxlint and Python directives in one comment's text (every directive,
 * not just the first). Oxlint honours its own `oxlint-disable` comments and those of ESLint.
 * @param {string} text comment content
 * @param {'js' | 'py'} lang
 * @returns {Directive[]}
 */
export function directives(text, lang) {
  /** @type {Directive[]} */
  const out = [];
  if (lang === 'js') {
    const t = text.replace(/^\s+/, '');
    const es = /^(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=$|\s)/.exec(t);
    if (es) {
      const { codes, rest } = eslintCodes(t.slice(es[0].length));
      out.push({ name: es[0], codes, rest });
    }
    return out;
  }
  for (const seg of text.split('#')) {
    const t = seg.trim();
    let m;
    if ((m = /^noqa\b/i.exec(t))) {
      const after = t.slice(m[0].length);
      const c = PY_CODES.exec(after);
      out.push({ name: 'noqa', codes: c ? c[1].split(/\s*,\s*/) : [], rest: c ? after.slice(c[0].length) : after });
    } else if ((m = /^(ruff|flake8)\s*:\s*noqa\b/i.exec(t))) {
      const after = t.slice(m[0].length);
      const c = PY_CODES.exec(after);
      out.push({ name: `${m[1].toLowerCase()}: noqa`, codes: c ? c[1].split(/\s*,\s*/) : [], rest: c ? after.slice(c[0].length) : after });
    } else if ((m = /^type\s*:\s*ignore\b(?:\[([^\]]*)\])?/.exec(t))) {
      out.push({ name: 'type: ignore', codes: m[1] ? m[1].split(/\s*,\s*/).filter((x) => x !== '') : [], rest: t.slice(m[0].length) });
    }
  }
  return out;
}

/**
 * Reason text: introduced by `--`, `-`, `:` or `because` right after the codes.
 * @param {string} rest
 * @returns {boolean}
 */
export function hasReasonText(rest) {
  const t = rest.replace(/\*\/\s*$/, '').trim();
  return /^(?:--|-|:)\s*\S/.test(t) || /^because\s+\S/i.test(t);
}

/**
 * All suppressions in a file. JS/TS files need the repository's TypeScript.
 * @param {string} path
 * @param {string} src
 * @param {TypeScriptApi | null} [ts]
 * @returns {Suppression[]}
 */
export function scanSuppressions(path, src, ts = null) {
  const lang = JS_EXT.test(path) ? 'js' : PY_EXT.test(path) ? 'py' : null;
  if (lang === null) return [];
  /** @type {Comment[]} */
  let comments;
  /** @type {Map<Comment, Directive[]>} */
  let tsByComment = new Map();
  if (lang === 'js') {
    if (!ts) throw typescriptMissing();
    const parsed = tsComments(ts, path, src);
    comments = parsed.comments;
    tsByComment = tsDirectives(parsed.sourceFile, comments);
  } else {
    comments = pyComments(src);
  }
  /** @type {Set<number>} */
  const reasonLines = new Set();
  for (const c of comments) if (/^\s*reason\s*:\s*\S/i.test(c.text)) reasonLines.add(c.line);
  /** @type {Suppression[]} */
  const out = [];
  for (const c of comments) {
    const found = [...directives(c.text, lang), ...(tsByComment.get(c) ?? [])];
    // ruff and flake8 honour file-level `ruff: noqa` / `flake8: noqa` only on a line of their own
    for (const d of found.filter((x) => !(lang === 'py' && c.ownLine === false && /^(?:ruff|flake8): noqa$/.test(x.name)))) {
      out.push({
        subject: d.codes.length > 0 ? `${d.name} ${d.codes.join(',')}` : d.name,
        line: d.line ?? c.line,
        hasReason: hasReasonText(d.rest) || reasonLines.has(c.line - 1),
      });
    }
  }
  return out.sort((a, b) => a.line - b.line || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
}

/**
 * @param {string} path
 * @returns {boolean}
 */
export function isSourceFile(path) {
  return JS_EXT.test(path) || PY_EXT.test(path);
}

/** @returns {import('../../base/diagnostics.mjs').ToolError} */
function typescriptMissing() {
  return engineMissing('suppressions needs typescript', "add typescript to the repo's devDependencies");
}

/**
 * Lexes JavaScript and TypeScript files in its own Node program: it loads the repository's
 * `typescript` (the first usable one of the given directories), reads from its input the paths of
 * the files relative to a base directory and prints the suppressions of each file on one line that
 * starts with the token it was given.
 */
const LEXER = `
const { createRequire } = await import('node:module');
const { join, resolve } = await import('node:path');
const { readFileSync } = await import('node:fs');
const [token, engine, base, ...dirs] = process.argv.slice(1);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString('utf8');
const done = (out) => process.stdout.write('\\n' + token + JSON.stringify(out) + '\\n', () => process.exit(0));
let ts = null;
for (const dir of dirs) {
  try {
    const req = createRequire(join(dir, 'package.json'));
    const mod = req(req.resolve('typescript'));
    if (mod && typeof mod.createSourceFile === 'function' && typeof mod.getLeadingCommentRanges === 'function') {
      ts = mod;
      break;
    }
  } catch {}
}
if (ts === null) {
  done({ typescript: null });
} else {
  const { scanSuppressions } = await import(engine);
  const files = [];
  let error = null;
  for (const file of JSON.parse(input)) {
    let text;
    try {
      text = readFileSync(resolve(base, file), 'utf8');
    } catch (err) {
      error = { path: file, reason: err && typeof err.code === 'string' ? err.code : String(err && err.message) };
      break;
    }
    files.push(scanSuppressions(file, text, ts));
  }
  done(error ? { error } : { typescript: String(ts.version), files });
}
`;

const LEXER_LABEL = 'the TypeScript lexer of suppressions';
const LEXER_INSTEAD = 'check that the typescript package of the repository loads on its own';

/**
 * The directories that the lexer looks for `typescript` from: the repository, then
 * `SQUARE2_TYPESCRIPT` (a directory with a typescript package, for square²'s own tests).
 * @param {string} repoRoot
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function typescriptDirs(repoRoot, env = process.env) {
  const override = env.SQUARE2_TYPESCRIPT;
  return override && existsSync(override) ? [repoRoot, resolve(override)] : [repoRoot];
}

/**
 * @param {unknown} s
 * @returns {boolean} whether the value is a suppression as the lexer prints it
 */
function isSuppression(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  const o = /** @type {Record<string, unknown>} */ (s);
  return typeof o.subject === 'string' && o.subject.trim() !== '' && typeof o.line === 'number' && Number.isInteger(o.line) && o.line >= 1 && typeof o.hasReason === 'boolean';
}

/**
 * Suppressions of JavaScript and TypeScript files, lexed by the repository's TypeScript in one
 * program started through `ctx.run`.
 * @param {import('../index.mjs').CheckContext} ctx with absolute roots
 * @param {string} base absolute directory that the paths are relative to
 * @param {string[]} files paths relative to `base`
 * @param {(file: string) => string} name how a diagnostic names a file
 * @returns {Promise<{ version: string, files: Suppression[][] }>}
 */
async function lexScripts(ctx, base, files, name) {
  const token = newToken();
  const argv = [process.execPath, '--input-type=module', '--eval', LEXER, '--', token, import.meta.url, base, ...typescriptDirs(ctx.model.root)];
  const roots = [ctx.model.root, base];
  const res = await start(ctx.run, argv, { cwd: ctx.model.root, input: JSON.stringify(files) }, { label: LEXER_LABEL, notice: ctx.notice, roots });
  /** @param {string} what */
  const unreadable = (what) => {
    noticeProgram(ctx.notice, LEXER_LABEL, res, roots);
    return engineFailed(`${LEXER_LABEL} ${what}`, LEXER_INSTEAD);
  };
  if (res.code !== 0) {
    noticeProgram(ctx.notice, LEXER_LABEL, res, roots);
    throw engineFailed(`${LEXER_LABEL} failed: it exited ${res.code}`, `${LEXER_INSTEAD}; its notices show the error`);
  }
  const line = tokenLine(res.stdout, token);
  if (line === null) throw unreadable('printed no result');
  /** @type {any} */
  let doc = null;
  try {
    doc = JSON.parse(line);
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw unreadable('printed unreadable output');
  if (doc.error && typeof doc.error === 'object' && typeof doc.error.path === 'string') {
    throw engineFailed(`${LEXER_LABEL} cannot read ${name(doc.error.path)}: ${String(doc.error.reason)}`, 'make the file readable or exclude it from the scope of the guardrail');
  }
  if (doc.typescript === null) throw typescriptMissing();
  const ok = typeof doc.typescript === 'string' && Array.isArray(doc.files) && doc.files.length === files.length
    && doc.files.every((/** @type {unknown} */ list) => Array.isArray(list) && list.every(isSuppression));
  if (!ok) throw unreadable('printed unreadable output');
  return { version: doc.typescript, files: doc.files };
}

/**
 * @param {string[]} dirs absolute directories
 * @returns {string} the deepest directory that holds all of them; the file system root of the first
 *   when there is none (the lexer resolves a path of another drive on its own)
 */
function commonDirectory(dirs) {
  if (dirs.length === 0) return '';
  /** @param {string} base @param {string} dir */
  const inside = (base, dir) => {
    const rel = relative(base, dir);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  let base = dirs[0];
  while (!dirs.every((d) => inside(base, d))) {
    const up = dirname(base);
    if (up === base) break;
    base = up;
  }
  return base;
}

/**
 * @param {import('../index.mjs').CheckContext} context
 * @param {import('../index.mjs').CheckTarget[]} given
 * @returns {Promise<import('../index.mjs').CheckResult[]>}
 */
async function checkMany(context, given) {
  const ctx = absoluteContext(context);
  const targets = absoluteTargets(given);
  const excludes = excludesOf(ctx.model);
  const plans = [];
  for (const target of targets) {
    const selectors = target.guardrails.map((guardrail) => ({ guardrail, select: ruleSelector(guardrail, excludes) }));
    const files = (await target.files()).filter(isSourceFile);
    const wanted = files.map((path) => ({ path, wanted: selectors.filter((s) => s.select(path)) })).filter((f) => f.wanted.length > 0);
    plans.push({ target, wanted, scripts: wanted.filter((f) => JS_EXT.test(f.path)).map((f) => f.path) });
  }
  const used = plans.filter((p) => p.scripts.length > 0).map((p) => p.target.root);
  const base = commonDirectory(used);
  const all = plans.flatMap((p) => p.scripts.map((path) => ({ rel: relative(base, join(p.target.root, path)), path })));
  const names = new Map(all.map((f) => [f.rel, f.path]));
  const lexed = all.length > 0 ? await lexScripts(ctx, base, all.map((f) => f.rel), (rel) => names.get(rel) ?? rel) : null;
  let next = 0;
  return plans.map(({ target, wanted, scripts }) => {
    /** @type {Map<string, Suppression[]>} */
    const byPath = new Map();
    for (const path of scripts) byPath.set(path, /** @type {{ files: Suppression[][] }} */ (lexed).files[next++]);
    /** @type {import('../index.mjs').RawFinding[]} */
    const findings = [];
    for (const { path, wanted: own } of wanted) {
      const found = JS_EXT.test(path) ? /** @type {Suppression[]} */ (byPath.get(path)) : scanSuppressions(path, readSource(target.root, path), null);
      for (const { guardrail } of own) {
        for (const s of found) {
          if (guardrail.require_reason && s.hasReason) continue;
          findings.push({
            guardrail: guardrail.id,
            path,
            line: s.line,
            subject: s.subject,
            message: guardrail.require_reason ? `has suppression ${s.subject} without a reason` : `has suppression ${s.subject}`,
          });
        }
      }
    }
    return { findings, version: lexed && scripts.length > 0 ? `typescript ${lexed.version}` : 'builtin', unknown: [] };
  });
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'suppressions',
  fixtures: true,
  async check(ctx) {
    const [result] = await checkMany(ctx, [{ root: ctx.root, guardrails: ctx.guardrails, files: ctx.files }]);
    return result;
  },
  checkMany,
};
