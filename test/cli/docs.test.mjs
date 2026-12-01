import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { matchAny } from '../../src/base/glob.mjs';
import { LEDGER_PATH } from '../../src/checks/builtin/ledger.mjs';
import { USAGE } from '../../src/cli/main.mjs';
import { CREDENTIAL_VARS } from '../../src/cli/review-cmd.mjs';
import { ALLOWED_ENV, ALLOWED_ENV_PREFIXES, DENIED_ENV } from '../../src/base/process.mjs';
import { MARKS } from '../../src/judge/ratchet.mjs';
import { BUILTIN_IDS, ENGINES } from '../../src/model/guardrails.mjs';
import { FIXTURES_DIR, MODEL_FILES } from '../../src/model/load.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @param {string} dir absolute
 * @returns {string[]} the Markdown files below the directory, relative to the repository
 */
function markdownBelow(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownBelow(abs));
    else if (entry.name.endsWith('.md')) out.push(relative(REPO, abs).split('\\').join('/'));
  }
  return out;
}

/** The documents that the tests keep true. */
const DOCUMENTS = ['README.md', 'llms.txt', 'CONTRIBUTING.md', ...markdownBelow(join(REPO, 'docs'))].sort();

/** @param {string} doc @returns {string} */
const textOf = (doc) => readFileSync(join(REPO, doc), 'utf8');

/**
 * The code of a document: every line of a fenced code block and every code span outside one.
 * @param {string} text
 * @returns {string[]}
 */
function codeOf(text) {
  /** @type {string[]} */
  const out = [];
  /** @type {string | null} */
  let fence = null;
  for (const line of text.split('\n')) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (open && open[1]?.[0] === fence[0] && /** @type {string} */ (open[1]).length >= fence.length && line.trim() === open[1]) fence = null;
      else out.push(line);
      continue;
    }
    if (open) {
      fence = /** @type {string} */ (open[1]);
      continue;
    }
    for (const m of line.matchAll(/(`+)(.+?)\1(?!`)/g)) out.push(/** @type {string} */ (m[2]).trim());
  }
  return out;
}

/** The commands of the usage text, with the second word of a command that has one. */
const COMMANDS = new Set(
  USAGE.split('\n')
    .filter((l) => /^ {2}[a-z]/.test(l))
    .map((l) => /** @type {string} */ (l.trim().split(/\s{2,}/)[0]).split(/\s+/))
    .map((words) => (/^[a-z][a-z-]*$/.test(words[1] ?? '') ? `${words[0]} ${words[1]}` : /** @type {string} */ (words[0]))),
);
const GROUPS = new Set([...COMMANDS].filter((c) => c.includes(' ')).map((c) => /** @type {string} */ (c.split(' ')[0])));
const OPTIONS = new Set([...USAGE.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]));

const INVOCATION = /(?:(?:^|[\s(`"'])square2|square2\.mjs)\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?/g;

/**
 * @param {string} code
 * @returns {{ commands: string[], options: string[] }} the square2 commands and the options that a piece of code names
 */
function namedIn(code) {
  /** @type {string[]} */
  const commands = [];
  let first = -1;
  for (const m of code.matchAll(INVOCATION)) {
    const word = /** @type {string} */ (m[1]);
    commands.push(GROUPS.has(word) ? `${word} ${m[2] ?? ''}`.trim() : word);
    if (first < 0) first = /** @type {number} */ (m.index);
  }
  const from = first >= 0 ? first : code.startsWith('--') ? 0 : -1;
  const options = from < 0 ? [] : [...code.slice(from).matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]);
  return { commands, options };
}

test('the documents are the ones of their kind, and the old ones are gone', () => {
  for (const doc of ['README.md', 'llms.txt', 'CONTRIBUTING.md', 'docs/guide.md', 'docs/reference.md', 'docs/trust-model.md', 'docs/decisions.md', 'docs/auth.md']) {
    assert.ok(DOCUMENTS.includes(doc), doc);
  }
  assert.ok(!existsSync(join(REPO, 'docs', 'consumer-guide.md')));
  assert.ok(!existsSync(join(REPO, 'docs', 'dune-rules.md')));
});

test('every square2 command and every option that a document names in code is in the usage text', () => {
  assert.ok(COMMANDS.has('check') && COMMANDS.has('baseline grow') && COMMANDS.has('review guard-env') && !COMMANDS.has('generate run'));
  assert.ok(OPTIONS.has('--only') && OPTIONS.has('--root') && OPTIONS.has('--help'));
  /** @type {string[]} */
  const wrong = [];
  let seen = 0;
  for (const doc of DOCUMENTS) {
    for (const code of codeOf(textOf(doc))) {
      const { commands, options } = namedIn(code);
      seen += commands.length;
      for (const c of commands) if (!COMMANDS.has(c)) wrong.push(`${doc}: square2 ${c} (in ${code})`);
      for (const o of options) if (!OPTIONS.has(o)) wrong.push(`${doc}: ${o} (in ${code})`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.ok(seen > 50, `only ${seen} commands named`);
});

test('the reader of commands and options finds what a piece of code names', () => {
  assert.deepEqual(namedIn('node tools/square2/bin/square2.mjs baseline grow --approval <id>'), { commands: ['baseline grow'], options: ['--approval'] });
  assert.deepEqual(namedIn('square2 check --rev HEAD'), { commands: ['check'], options: ['--rev'] });
  assert.deepEqual(namedIn('--only <ids>'), { commands: [], options: ['--only'] });
  assert.deepEqual(namedIn('git push --no-verify'), { commands: [], options: [] });
  assert.deepEqual(namedIn('git archive <base> tools/square2 check'), { commands: [], options: [] });
  assert.deepEqual(namedIn('square2 config get branch'), { commands: ['config'], options: [] });
  assert.ok(!COMMANDS.has('config'));
  assert.ok(!OPTIONS.has('--rev'));
});

/** The files of a consumer that the starter model or the schema defines. */
const STARTER = join(REPO, 'templates', 'consumer');
const CONSUMER_FILES = new Set([...Object.values(MODEL_FILES), LEDGER_PATH]);
const CONSUMER_DIRS = [`${FIXTURES_DIR}/`, '.square2/replay/', `${dirname(LEDGER_PATH)}/`];
const STARTER_ANCHORS = /** @type {{ anchors: string[] }} */ (JSON.parse(readFileSync(join(STARTER, '.square2', 'policy.json'), 'utf8'))).anchors;

/**
 * @param {string} path a path of a document, from the top of the repository
 * @returns {boolean}
 */
function named(path) {
  const bare = path.replace(/\/$/, '');
  if (path.startsWith('.square2/')) {
    return existsSync(join(STARTER, bare)) || CONSUMER_FILES.has(bare) || CONSUMER_DIRS.some((d) => path.startsWith(d) || `${bare}/` === d) || matchAny(bare, STARTER_ANCHORS);
  }
  return existsSync(join(REPO, bare));
}

test('every file under .square2/, templates/, schemas/ or docs/ that a document names exists or is a file of a consumer', () => {
  /** @type {string[]} */
  const missing = [];
  let seen = 0;
  for (const doc of DOCUMENTS) {
    const text = textOf(doc);
    for (const m of text.matchAll(/(?<![\w./-])((?:\.square2|templates|schemas|docs)\/[^\s`'"()<>[\]{}*,;|#]*)/g)) {
      const after = text[/** @type {number} */ (m.index) + m[0].length] ?? '';
      if ('<*{'.includes(after) && after !== '') continue;
      const path = /** @type {string} */ (m[1]).replace(/[.:]+$/, '');
      seen++;
      if (!named(path)) missing.push(`${doc}: ${path}`);
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(seen > 30, `only ${seen} paths named`);
  assert.ok(!named('.square2/rules/a.yaml') && !named('docs/consumer-guide.md') && named('.square2/decisions.md') && named('.square2/fixtures/X-Y/bad/a.js'));
});

/**
 * @param {unknown} node
 * @param {Set<string>} into
 * @returns {Set<string>} the property names of every object of a schema
 */
function schemaKeys(node, into = new Set()) {
  if (Array.isArray(node)) for (const n of node) schemaKeys(n, into);
  else if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'properties' && v !== null && typeof v === 'object' && !Array.isArray(v)) for (const name of Object.keys(v)) into.add(name);
      schemaKeys(v, into);
    }
  }
  return into;
}

/** The key that the schema keeps for a commit in place of decided_by, and that no document names. */
const UNNAMED_KEYS = ['born_from'];

test('every key of the model that the reference lists is in the schema, and every key of the schema is listed', () => {
  /** @type {Set<string>} */
  const schema = new Set();
  for (const file of ['model.v2.json', 'baseline.v2.json', 'exceptions.v2.json', 'approvals.v2.json', 'ledger-line.v1.json']) {
    schemaKeys(JSON.parse(readFileSync(join(REPO, 'schemas', file), 'utf8')), schema);
  }
  for (const k of UNNAMED_KEYS) {
    assert.ok(schema.has(k), k);
    schema.delete(k);
  }
  const lines = textOf('docs/reference.md').split('\n');
  const start = lines.indexOf('## Model files');
  assert.ok(start >= 0, 'docs/reference.md has a section "## Model files"');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  /** @type {Set<string>} */
  const listed = new Set();
  for (const line of lines.slice(start, end < 0 ? undefined : end)) {
    if (!line.startsWith('|') || /^\|[\s|:-]+$/.test(line)) continue;
    const cell = /** @type {string} */ (line.split(/(?<!\\)\|/)[1]);
    for (const m of cell.matchAll(/`([^`]+)`/g)) {
      if (/^\$?[a-z][a-z0-9_]*$/.test(/** @type {string} */ (m[1]))) listed.add(/** @type {string} */ (m[1]));
    }
  }
  assert.deepEqual([...listed].filter((k) => !schema.has(k)).sort(), [], 'listed, but not in the schema');
  assert.deepEqual([...schema].filter((k) => !listed.has(k)).sort(), [], 'in the schema, but not listed');
});

test('every diagnostic code that a document names is produced in src/', () => {
  /** @param {string} dir @returns {string} */
  const sources = (dir) => readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.mjs') ? readFileSync(join(dir, e.name), 'utf8') : '')).join('\n');
  const src = sources(join(REPO, 'src'));
  /** @type {string[]} */
  const unknown = [];
  /** @type {Set<string>} */
  const codes = new Set();
  for (const doc of DOCUMENTS) {
    for (const m of textOf(doc).matchAll(/\[(S2-[A-Z0-9-]+)\]/g)) {
      const code = /** @type {string} */ (m[1]);
      codes.add(code);
      if (![`'${code}'`, `"${code}"`, `[${code}]`].some((t) => src.includes(t))) unknown.push(`${doc}: ${code}`);
    }
  }
  assert.deepEqual(unknown, []);
  for (const code of ['S2-USAGE', 'S2-MODEL', 'S2-POLICY', 'S2-ADOPTION', 'S2-BASELINE-STALE']) assert.ok(codes.has(code), code);
});

/**
 * @param {string} text
 * @returns {string} the anchor that GitHub gives a heading
 */
function slug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

/**
 * @param {string} doc
 * @returns {Set<string>} the anchors of a document: its headings and its anchor lines
 */
function anchorsOf(doc) {
  const text = textOf(doc);
  const out = new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(/** @type {string} */ (m[1]))));
  for (const m of text.matchAll(/<a id="([^"]+)"><\/a>/g)) out.add(/** @type {string} */ (m[1]));
  return out;
}

test('every link between the documents resolves, with its anchor', () => {
  /** @type {string[]} */
  const broken = [];
  let seen = 0;
  for (const doc of DOCUMENTS) {
    for (const m of textOf(doc).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = /** @type {string} */ (m[1]);
      if (/^[a-z][a-z+.-]*:/i.test(target)) continue;
      seen++;
      const [file, anchor] = target.split('#');
      const path = file === '' ? doc : relative(REPO, join(REPO, dirname(doc), /** @type {string} */ (file))).split('\\').join('/');
      if (!existsSync(join(REPO, path))) {
        broken.push(`${doc}: ${target}`);
        continue;
      }
      if (anchor !== undefined && !(path.endsWith('.md') && statSync(join(REPO, path)).isFile() && anchorsOf(path).has(anchor))) broken.push(`${doc}: ${target}`);
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(seen > 20, `only ${seen} links`);
  assert.ok(anchorsOf('docs/guide.md').has('go-back'));
});

test('no document holds a word of the old version', () => {
  const OLD = [/config\.yaml/, /check --rev/, /config get/, /\.square2\/rules/, /born_from/, /enabled:/, /escape record/i, /\bdune\b/i];
  /** @type {string[]} */
  const found = [];
  for (const doc of DOCUMENTS) {
    const text = textOf(doc);
    for (const word of OLD) if (word.test(text)) found.push(`${doc}: ${word.source}`);
  }
  assert.deepEqual(found, []);
});

test('the decisions hold an anchor line directly above each heading, with lower-case ids joined by hyphens', () => {
  const lines = textOf('docs/decisions.md').split('\n');
  /** @type {string[]} */
  const ids = [];
  lines.forEach((line, i) => {
    if (!line.startsWith('## ')) return;
    const m = /^<a id="([^"]+)"><\/a>$/.exec(lines[i - 1] ?? '');
    assert.ok(m, `no anchor line above ${line}`);
    assert.match(/** @type {string} */ (m[1]), /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    ids.push(/** @type {string} */ (m[1]));
  });
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['layers-and-imports', 'zero-runtime-dependencies', 'one-process-runner', 'one-glob-dialect', 'judge-is-base-copy']) assert.ok(ids.includes(id), id);
});

/**
 * The prose and the code of a document, apart: `prose` is the text outside fenced code blocks with
 * every code span removed; `fenced` marks the lines that stand inside a fenced code block.
 * @param {string} text
 * @returns {{ prose: string, fenced: boolean[] }}
 */
function splitCode(text) {
  /** @type {string[]} */
  const prose = [];
  /** @type {boolean[]} */
  const fenced = [];
  /** @type {string | null} */
  let fence = null;
  for (const line of text.split('\n')) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      fenced.push(true);
      if (open && open[1]?.[0] === fence[0] && /** @type {string} */ (open[1]).length >= fence.length && line.trim() === open[1]) fence = null;
      prose.push('');
      continue;
    }
    if (open) {
      fence = /** @type {string} */ (open[1]);
      fenced.push(true);
      prose.push('');
      continue;
    }
    fenced.push(false);
    prose.push(line.replace(/(`+)(.+?)\1(?!`)/g, ' '));
  }
  return { prose: prose.join('\n'), fenced };
}

/** The option rows of the usage text: each command with the options of its synopsis. */
const COMMAND_OPTIONS = (() => {
  /** @type {Map<string, Set<string>>} */
  const out = new Map();
  for (const line of USAGE.split('\n')) {
    if (!/^ {2}[a-z]/.test(line)) continue;
    const synopsis = /** @type {string} */ (line.trim().split(/\s{2,}/)[0]);
    const words = synopsis.split(/\s+/);
    const name = GROUPS.has(/** @type {string} */ (words[0])) && /^[a-z][a-z-]*$/.test(words[1] ?? '') ? `${words[0]} ${words[1]}` : /** @type {string} */ (words[0]);
    const set = out.get(name) ?? new Set(['--root', '--help', '-h']);
    for (const m of synopsis.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) set.add(m[0]);
    out.set(name, set);
  }
  return out;
})();

/**
 * Every call of square2 in a piece of code: after `square2` or `square2.mjs`, or, with `spanStart`,
 * a piece that starts with a command of the table. Calls end at `&&`, `||`, `;` and ` | `.
 * @param {string} code
 * @param {boolean} spanStart
 * @returns {Array<{ command: string | null, words: string, options: string[] }>} command null: not a command of the table
 */
function callsIn(code, spanStart) {
  /** @type {Array<{ command: string | null, words: string, options: string[] }>} */
  const out = [];
  for (const segment of code.split(/&&|\|\||;| \| /)) {
    /** @type {string | null} */
    let rest = null;
    const m = /(?:(?:^|[\s(`"'])square2|square2\.mjs)\s+(.*)$/.exec(segment);
    if (m) rest = /** @type {string} */ (m[1]);
    else if (spanStart) {
      const first = /^([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?(?=\s|$)/.exec(segment.trim());
      if (first && (COMMANDS.has(/** @type {string} */ (first[1])) || (GROUPS.has(/** @type {string} */ (first[1])) && COMMANDS.has(`${first[1]} ${first[2] ?? ''}`)))) rest = segment.trim();
    }
    if (rest === null) continue;
    /** @type {string[]} */
    const before = [];
    for (let lead = /^(--?[a-z][a-z-]*)(?:=\S*)?(?:\s+|$)/.exec(rest); lead; lead = /^(--?[a-z][a-z-]*)(?:=\S*)?(?:\s+|$)/.exec(rest)) {
      before.push(/** @type {string} */ (lead[1]));
      rest = rest.slice(lead[0].length);
      if (lead[1] === '--root' && !lead[0].includes('=')) rest = rest.replace(/^\S+\s*/, '');
    }
    const w = /^([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?/.exec(rest);
    if (!w) {
      if (before.some((o) => !['--root', '--help', '-h'].includes(o))) out.push({ command: null, words: before.join(' '), options: [] });
      continue;
    }
    const word = /** @type {string} */ (w[1]);
    const command = GROUPS.has(word) ? (COMMANDS.has(`${word} ${w[2] ?? ''}`) ? `${word} ${w[2]}` : null) : COMMANDS.has(word) ? word : null;
    const after = command === null ? rest : rest.slice(rest.indexOf(word) + (command ?? word).length);
    out.push({ command, words: GROUPS.has(word) ? `${word} ${w[2] ?? ''}`.trim() : word, options: [...before.filter((o) => !['--root', '--help', '-h'].includes(o)).map((o) => `${o} (before the command)`), ...[...after.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((x) => x[0])] });
  }
  return out;
}

/**
 * @param {string} text
 * @returns {string[]} the problems of the calls of square2 that a document names: a word that is no command, an option that its command does not take
 */
function callProblems(text) {
  /** @type {string[]} */
  const wrong = [];
  /** @type {string | null} */
  let fence = null;
  let continued = '';
  /** @param {string} code @param {boolean} spanStart */
  const check = (code, spanStart) => {
    for (const c of callsIn(code, spanStart)) {
      if (c.command === null) wrong.push(`square2 ${c.words} (in ${code})`);
      else for (const o of c.options) if (!COMMAND_OPTIONS.get(c.command)?.has(o)) wrong.push(`${c.command} ${o} (in ${code})`);
    }
  };
  for (const line of text.split('\n')) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (open && open[1]?.[0] === fence[0] && /** @type {string} */ (open[1]).length >= fence.length && line.trim() === open[1]) {
        fence = null;
        if (continued !== '') check(continued, false);
        continued = '';
      } else if (/\\\s*$/.test(line)) continued += `${line.replace(/\\\s*$/, '')} `;
      else {
        check(`${continued}${line}`, false);
        continued = '';
      }
      continue;
    }
    if (open) {
      fence = /** @type {string} */ (open[1]);
      continue;
    }
    for (const m of line.matchAll(/(`+)(.+?)\1(?!`)/g)) check(/** @type {string} */ (m[2]).trim(), true);
    const plain = line.replace(/(`+)(.+?)\1(?!`)/g, ' ');
    for (const m of plain.matchAll(/(?<![\w/.<-])square2 ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)) {
      const word = /** @type {string} */ (m[1]);
      const ok = GROUPS.has(word) ? COMMANDS.has(`${word} ${m[2] ?? ''}`) : COMMANDS.has(word);
      if (!ok) wrong.push(`square2 ${word}${m[2] ? ` ${m[2]}` : ''} (in prose)`);
      else {
        const command = GROUPS.has(word) ? `${word} ${m[2]}` : word;
        const clause = /^[^.,;:)]*/.exec(plain.slice(/** @type {number} */ (m.index) + m[0].length))?.[0] ?? '';
        for (const o of clause.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) if (!COMMAND_OPTIONS.get(command)?.has(o[0])) wrong.push(`${command} ${o[0]} (in prose)`);
      }
    }
  }
  return wrong;
}

test('every call of square2 in a document names a command of the table, and only options that this command takes', () => {
  assert.ok(COMMAND_OPTIONS.get('judge')?.has('--head') && !COMMAND_OPTIONS.get('judge')?.has('--only'));
  assert.ok(COMMAND_OPTIONS.get('check')?.has('--root') && COMMAND_OPTIONS.get('baseline grow')?.has('--approval'));
  /** @type {string[]} */
  const wrong = [];
  for (const doc of DOCUMENTS) for (const p of callProblems(textOf(doc))) wrong.push(`${doc}: ${p}`);
  assert.deepEqual(wrong, []);
  assert.ok(DOCUMENTS.reduce((n, d) => n + codeOf(textOf(d)).reduce((k, c) => k + callsIn(c, true).filter((x) => x.command !== null).length, 0), 0) > 80);
  assert.deepEqual(callProblems('Run `square2 judge --only x`.'), ['judge --only (in square2 judge --only x)']);
  assert.deepEqual(callProblems('Run `check --bogus <rev>`.'), ['check --bogus (in check --bogus <rev>)']);
  assert.deepEqual(callProblems('Then run square2 baseline prune.'), ['square2 baseline prune (in prose)']);
  assert.deepEqual(callProblems('```sh\nnode tools/square2/bin/square2.mjs replay --guardrail X-Y --approval z\n```\n'), ['replay --approval (in node tools/square2/bin/square2.mjs replay --guardrail X-Y --approval z)']);
  assert.deepEqual(callProblems('`review.exclude`, `judge-pr`, `budget`, `git push --no-verify`'), []);
});

/**
 * The text literals of a source file, as the TypeScript parser reads them: every string literal and
 * every part of a template literal, with the strings inside its `${...}` parts; no comment and no
 * regular expression.
 * @param {string} source
 * @returns {string[]}
 */
function literalsOf(source) {
  /** @type {string[]} */
  const out = [];
  const file = ts.createSourceFile('x.mjs', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/** @param {string} dir @returns {string[]} the .mjs files below the directory */
const sourceFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith('.mjs') ? [join(dir, e.name)] : []));

/**
 * @param {string[]} files
 * @returns {Set<string>} the diagnostic codes in the text literals of the files
 */
function printedCodes(files) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const f of files) for (const l of literalsOf(readFileSync(f, 'utf8'))) for (const m of l.matchAll(/(?<![A-Z0-9-])S2-[A-Z]+(?:-[A-Z]+)*(?![A-Z0-9-])/g)) out.add(m[0]);
  return out;
}

/**
 * @param {string} reference the text of docs/reference.md
 * @returns {Set<string>} the codes of the table of the section "Diagnostic codes"
 */
function listedCodes(reference) {
  const lines = reference.split('\n');
  const start = lines.indexOf('## Diagnostic codes');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return new Set(lines.slice(start, end < 0 ? undefined : end).flatMap((l) => [...l.matchAll(/^\| `\[(S2-[A-Z0-9-]+)\]` \|/g)].map((m) => /** @type {string} */ (m[1]))));
}

test('the diagnostic codes of the documents are the codes in the text literals of src/, and the reference lists every one', () => {
  assert.deepEqual(literalsOf("// 'S2-A'\nconst a = 'S2-B'; /* \"S2-C\" */ const r = /'S2-D/; const t = `x ${'S2-E'}`;\n"), ['S2-B', 'x ', 'S2-E', '']);
  assert.deepEqual(literalsOf("function f() { return /'S2-FAKE/; }\nconst g = () => /\"x/;\nconst ok = 'S2-REAL';\n"), ['S2-REAL']);
  const printed = printedCodes(sourceFiles(join(REPO, 'src')));
  const listed = listedCodes(textOf('docs/reference.md'));
  assert.ok(printed.has('S2-USAGE') && printed.has('S2-ENGINE-FAILED') && !printed.has('S2-DEP'));
  assert.deepEqual([...printed].filter((c) => !listed.has(c)).sort(), [], 'printed by the tool, but not in the list of docs/reference.md');
  assert.deepEqual([...listed].filter((c) => !printed.has(c)).sort(), [], 'in the list of docs/reference.md, but printed by no text of src/');
  /** @type {string[]} */
  const unknown = [];
  for (const doc of DOCUMENTS) for (const m of textOf(doc).matchAll(/\[(S2-[A-Z0-9-]+)\]/g)) if (!printed.has(/** @type {string} */ (m[1]))) unknown.push(`${doc}: ${m[1]}`);
  assert.deepEqual(unknown, []);
});

/**
 * @param {string} doc
 * @returns {Set<string>} the anchors of a document outside fenced code blocks: its headings and its anchor lines
 */
function anchorsOutsideCode(doc) {
  const text = textOf(doc);
  const { fenced } = splitCode(text);
  /** @type {Set<string>} */
  const out = new Set();
  text.split('\n').forEach((line, i) => {
    if (fenced[i]) return;
    const h = /^#{1,6}\s+(.+)$/.exec(line);
    if (h) out.add(slug(/** @type {string} */ (h[1])));
    for (const m of line.matchAll(/<a id="([^"]+)"><\/a>/g)) out.add(/** @type {string} */ (m[1]));
  });
  return out;
}

/**
 * @param {string} doc
 * @param {string} text
 * @returns {string[]} the links of the prose of a document that do not resolve, a link with a title too
 */
function brokenLinks(doc, text) {
  /** @type {string[]} */
  const broken = [];
  for (const m of splitCode(text).prose.matchAll(/\]\(\s*([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    const target = /** @type {string} */ (m[1]);
    if (/^[a-z][a-z+.-]*:/i.test(target)) continue;
    const [file, anchor] = target.split('#');
    const path = file === '' ? doc : relative(REPO, join(REPO, dirname(doc), /** @type {string} */ (file))).split('\\').join('/');
    if (!existsSync(join(REPO, path))) broken.push(`${doc}: ${target}`);
    else if (anchor !== undefined && !(path.endsWith('.md') && statSync(join(REPO, path)).isFile() && anchorsOutsideCode(path).has(anchor))) broken.push(`${doc}: ${target}`);
  }
  return broken;
}

test('every link of the prose resolves, also with a title, and an anchor counts only outside a fenced code block', () => {
  /** @type {string[]} */
  const broken = [];
  for (const doc of DOCUMENTS) broken.push(...brokenLinks(doc, textOf(doc)));
  assert.deepEqual(broken, []);
  assert.deepEqual(brokenLinks('README.md', '[a](docs/nope.md "A title")'), ['README.md: docs/nope.md']);
  assert.deepEqual(brokenLinks('README.md', '[a](docs/guide.md#no-console)'), ['README.md: docs/guide.md#no-console']);
  assert.ok(!anchorsOutsideCode('docs/guide.md').has('no-console') && anchorsOf('docs/guide.md').has('no-console'));
});

/** The words of the old version, without case and with any white space between their words. */
const OLD_WORDS = [/config\.yaml/i, /check\s+--rev/i, /config\s+get/i, /\.square2\/rules/i, /born_from/i, /enabled:/i, /escape\s+records?/i, /dune/i, /SQUARE2_DIR/i, /check-policy/i];

test('no document holds a word of the old version, in any case and with any white space', () => {
  /** @type {string[]} */
  const found = [];
  for (const doc of DOCUMENTS) for (const w of OLD_WORDS) if (w.test(textOf(doc))) found.push(`${doc}: ${w.source}`);
  assert.deepEqual(found, []);
  for (const text of ['Config.yaml', 'BORN_FROM', 'run check\n--rev HEAD', 'the dune_rule key', 'Escape  Records', 'SQUARE2_DIR=x', 'check-policy']) {
    assert.ok(OLD_WORDS.some((w) => w.test(text)), text);
  }
});

/**
 * @param {string} path a path that a document names, from the top of the repository, with no wildcard
 * @returns {boolean} whether it exists in the repository or is a file of a consumer that the starter model or the schema defines
 */
function namedStrictly(path) {
  const bare = path.replace(/\/$/, '');
  if (/^\.(?:github|githooks)\//.test(path)) return existsSync(join(STARTER, bare));
  if (path.startsWith('tools/square2/')) return existsSync(join(REPO, bare.slice('tools/square2/'.length)));
  if (path.startsWith('.square2/')) {
    if (existsSync(join(STARTER, bare)) || CONSUMER_FILES.has(bare) || `${bare}/` === `${dirname(LEDGER_PATH)}/`) return true;
    if ([`${FIXTURES_DIR}/`, '.square2/replay/'].some((d) => path.startsWith(d) || `${bare}/` === d)) return true;
    return STARTER_NAMES.has(bare) && matchAny(bare, STARTER_ANCHORS);
  }
  if (path.startsWith('src/') && !existsSync(join(REPO, bare))) return STARTER_SRC.has(bare);
  return existsSync(join(REPO, bare));
}

const STARTER_README = readFileSync(join(STARTER, '.square2', 'README.md'), 'utf8');

/** The exact paths under src/ that the starter README names: the files of its examples. */
const STARTER_SRC = new Set([...STARTER_README.matchAll(/(?<![\w./-])src\/[^\s`'"()<>[\]{}*,;|#]+/g)].map((m) => m[0].replace(/[.:]+$/, '')));

/** The exact paths under .square2/ that the starter README names, such as the file of its decision. */
const STARTER_NAMES = new Set([...STARTER_README.matchAll(/(?<![\w./-])\.square2\/[^\s`'"()<>[\]{}*,;|#]+/g)].map((m) => m[0].replace(/[.:]+$/, '')));

/**
 * @param {string} dir absolute
 * @returns {string[]} every file below the directory, relative to it, without node_modules and .git
 */
function filesBelow(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} at */
  const walk = (at) => {
    for (const e of readdirSync(join(dir, at), { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const rel = at === '' ? e.name : `${at}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else out.push(rel);
    }
  };
  walk('');
  return out;
}

/** The files that a glob of a document may match: of the repository, of the starter, of the vendored copy, and the fixed files of a consumer. */
const GLOB_FILES = (() => {
  const repo = filesBelow(REPO);
  const starter = filesBelow(STARTER);
  return [...repo, ...starter, ...repo.map((f) => `tools/square2/${f}`), ...CONSUMER_FILES];
})();

/**
 * @param {string} text
 * @returns {string[]} the paths of a text under .square2/, .github/, .githooks/, tools/square2/, templates/, schemas/, docs/, src/, bin/ or test/ that do not exist; a path before a placeholder is checked up to its last directory, and a glob must match a file
 */
function missingPaths(text) {
  /** @type {string[]} */
  const missing = [];
  for (const m of text.matchAll(/(?<![\w./-])(?:\.\/)*((?:\.square2|\.github|\.githooks|tools\/square2|templates|schemas|docs|src|bin|test)\/[^\s`'"()<>[\],;|#]*)/g)) {
    const after = text[/** @type {number} */ (m.index) + m[0].length] ?? '';
    let path = /** @type {string} */ (m[1]).replace(/[.:]+$/, '');
    if (after === '<' || after === '[') {
      path = path.slice(0, path.lastIndexOf('/') + 1);
      if (/[*?{}]/.test(path)) path = path.slice(0, path.search(/[^/]*[*?{}]/));
    }
    if (/[*?{}]/.test(path)) {
      if (!GLOB_FILES.some((f) => matchAny(f, [path]))) missing.push(path);
    } else if (!namedStrictly(path)) missing.push(path);
  }
  return missing;
}

test('every path under .square2/, templates/, schemas/, docs/, src/, bin/ or test/ that a document names exists, also before a placeholder', () => {
  /** @type {string[]} */
  const missing = [];
  for (const doc of DOCUMENTS) for (const p of missingPaths(textOf(doc))) missing.push(`${doc}: ${p}`);
  assert.deepEqual(missing, []);
  assert.deepEqual(missingPaths('`src/base/nope.mjs`, `bin/nope.mjs`, `test/nope/x.test.mjs`'), ['src/base/nope.mjs', 'bin/nope.mjs', 'test/nope/x.test.mjs']);
  assert.deepEqual(missingPaths('`.square2/ledger/other.jsonl` and `.square2/ledger/defects.jsonl`'), ['.square2/ledger/other.jsonl']);
  assert.deepEqual(missingPaths('`.square2/nope/<id>.json`, `.square2/replay/<id>.json`, `src/**`, `test/<layer>/`'), ['.square2/nope/']);
  assert.deepEqual(missingPaths('`src/app.js`, `src/legacy.js`, `src/api.mjs`'), []);
  assert.deepEqual(missingPaths('`src/app`, `./src/nope.mjs`, `./docs/guide.md`, `./.square2/nope.json`'), ['src/app', 'src/nope.mjs', '.square2/nope.json']);
});

/**
 * A schema node with its `$ref` resolved and the properties of both merged; a union of objects
 * gets the properties of its object branches.
 * @param {any} schema
 * @param {any} node
 * @returns {any}
 */
function resolved(schema, node, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > 32) return {};
  let out = { ...node };
  if (typeof node.$ref === 'string') {
    const target = resolved(schema, pointer(schema, node.$ref.slice(1)), depth + 1);
    const { $ref, ...own } = node;
    out = { ...target, ...own };
    if (target.properties || own.properties) out.properties = { ...(target.properties ?? {}), ...(own.properties ?? {}) };
  }
  if (Array.isArray(out.anyOf) && out['x-policy'] === undefined && out.properties === undefined) {
    const branches = out.anyOf.map((/** @type {any} */ b) => resolved(schema, b, depth + 1)).filter((/** @type {any} */ b) => b.properties);
    if (branches.length > 0) {
      /** @type {Record<string, any>} */
      const properties = {};
      for (const b of branches) for (const [k, v] of Object.entries(b.properties)) if (!(k in properties)) properties[k] = v;
      out = { ...out, type: 'object', properties };
    }
  }
  return out;
}

/**
 * @param {any} schema
 * @param {string} ptr a JSON pointer
 * @returns {any}
 */
function pointer(schema, ptr) {
  let node = schema;
  for (const part of ptr.split('/').filter((p) => p !== '')) node = node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
  assert.ok(node !== undefined, `the schema has ${ptr}`);
  return node;
}

/**
 * The word of the column "Judge" for a key: its mark, or a rule of the judge for a key without one.
 * @param {any} schema
 * @param {any} node
 * @returns {string}
 */
function judgeWord(schema, node) {
  const spec = resolved(schema, node);
  if (typeof spec['x-policy'] === 'string') return spec['x-policy'];
  if (spec.const !== undefined) return '';
  if (spec.items) {
    const items = resolved(schema, spec.items);
    if (items.properties?.id) return 'by id';
  }
  const plain = (/** @type {unknown} */ v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (plain(spec.properties) || plain(spec.additionalProperties)) return 'by field';
  return '(none)';
}

/** Words of the judge for keys whose rule the judge fixes in code, not by a mark. */
const FIXED_JUDGE = new Map([['model.v2.json#/$defs/guardrail state', 'rank'], ['model.v2.json#/$defs/guardrail proof', 'first proof free']]);

/** Every object of the schemas that has its own table in docs/reference.md. */
const KEY_TABLES = [
  ...['policy', 'policy/properties/engines/additionalProperties', 'policy/properties/commands', 'guardrails', 'guardrail', 'failure_proof decision_proof', 'engine_check external_check',
    'architecture', 'workspace', 'layer', 'unit', 'zone', 'edges', 'edge', 'store', 'store/properties/owner', 'registry', 'registry/properties/generator', 'reserved', 'journeys', 'owner',
    'generated_marker', 'generated_marker/properties/patterns/items', 'review', 'review/properties/reviewers/items', 'review/properties/price', 'review/properties/budget/anyOf/1',
    'review/properties/trailers', 'lock'].map((d) => d.split(' ').map((x) => `model.v2.json#/$defs/${x}`).join(' ')),
  'baseline.v2.json#', 'baseline.v2.json#/properties/entries/items',
  'exceptions.v2.json#', 'exceptions.v2.json#/properties/exceptions/items', 'approvals.v2.json#', 'approvals.v2.json#/properties/approvals/items', 'ledger-line.v1.json#',
  'report.v2.json#', 'report.v2.json#/properties/tool', 'report.v2.json#/properties/plan', 'report.v2.json#/$defs/stats', 'report.v2.json#/$defs/finding', 'report.v2.json#/$defs/stale', 'report.v2.json#/$defs/policy',
].sort();

/**
 * The tables of keys of the reference: each has the line `<!-- keys: <file>#<pointer> ... -->`
 * directly above it.
 * @param {string} text
 * @returns {Array<{ keys: string, line: number, header: string[], rows: string[][] }>}
 */
function keyTables(text) {
  const lines = text.split('\n');
  /** @type {Array<{ keys: string, line: number, header: string[], rows: string[][] }>} */
  const out = [];
  lines.forEach((line, i) => {
    const m = /^<!-- keys: (.+) -->$/.exec(line);
    if (!m) return;
    /** @param {string} l */
    const cells = (l) => l.slice(1, l.endsWith('|') ? -1 : undefined).split(/(?<!\\)\|/).map((c) => c.trim());
    const header = cells(lines[i + 1] ?? '');
    /** @type {string[][]} */
    const rows = [];
    for (let j = i + 3; j < lines.length && (lines[j] ?? '').startsWith('|'); j++) rows.push(cells(/** @type {string} */ (lines[j])));
    out.push({ keys: /** @type {string} */ (m[1]).trim(), line: i + 1, header, rows });
  });
  return out;
}

/** @type {Map<string, any>} */
const SCHEMAS = new Map();
/** @param {string} file @returns {any} */
const schemaFile = (file) => SCHEMAS.get(file) ?? SCHEMAS.set(file, JSON.parse(readFileSync(join(REPO, 'schemas', file), 'utf8'))).get(file);

/**
 * @param {string} text the text of docs/reference.md
 * @returns {string[]} every difference between a table of keys and its objects of the schema: a key too many or missing, a wrong "Required", a wrong "Judge"
 */
function keyTableProblems(text) {
  /** @type {string[]} */
  const out = [];
  const tables = keyTables(text);
  const lines = text.split('\n');
  const { fenced } = splitCode(text);
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && (lines[i] ?? '').startsWith('| Key |') && !/^<!-- keys: /.test(lines[i - 1] ?? '')) out.push(`line ${i + 1}: a table of keys without its line of keys`);
  }
  const seen = tables.map((t) => t.keys).sort();
  if (JSON.stringify(seen) !== JSON.stringify(KEY_TABLES)) out.push(`the tables are ${JSON.stringify(seen)}, not ${JSON.stringify(KEY_TABLES)}`);
  for (const t of tables) {
    const refs = t.keys.split(/\s+/).map((r) => {
      const [file, ptr] = /** @type {[string, string]} */ (r.split('#'));
      const schema = schemaFile(file);
      return { ref: r, schema, node: resolved(schema, pointer(schema, ptr ?? '')) };
    });
    /** @type {Map<string, any>} */
    const props = new Map();
    for (const r of refs) for (const [k, v] of Object.entries(r.node.properties ?? {})) if (!UNNAMED_KEYS.includes(k) && !props.has(k)) props.set(k, { node: v, schema: r.schema, ref: r.ref });
    const required = new Set(Object.keys(Object.fromEntries(props)).filter((k) => refs.every((r) => (r.node.required ?? []).includes(k))));
    const keyCol = t.header.indexOf('Key');
    const reqCol = t.header.indexOf('Required');
    const judgeCol = t.header.indexOf('Judge');
    /** @type {Set<string>} */
    const listed = new Set();
    for (const row of t.rows) {
      const key = /^`([^`]+)`$/.exec(row[keyCol] ?? '')?.[1];
      if (key === undefined) {
        out.push(`line ${t.line}: a row without a key: ${row.join(' | ')}`);
        continue;
      }
      if (listed.has(key)) out.push(`line ${t.line}: ${key} twice`);
      listed.add(key);
      const p = props.get(key);
      if (p === undefined) {
        out.push(`line ${t.line} (${t.keys}): ${key} is not a key of this object`);
        continue;
      }
      if (reqCol >= 0 && (row[reqCol] ?? '').startsWith('yes') !== required.has(key)) out.push(`line ${t.line} (${t.keys}): ${key} is ${required.has(key) ? '' : 'not '}required`);
      if (reqCol >= 0 && row[reqCol] === 'no' && refs.some((r) => (r.node.required ?? []).includes(key))) out.push(`line ${t.line} (${t.keys}): ${key} is required by one of its objects, so it is not plain no`);
      if (judgeCol >= 0) {
        const want = FIXED_JUDGE.get(`${p.ref} ${key}`) ?? judgeWord(p.schema, p.node);
        const cell = row[judgeCol] ?? '';
        if (cell !== want && !cell.startsWith(`${want}:`)) out.push(`line ${t.line} (${t.keys}): Judge of ${key} is ${JSON.stringify(cell)}, not ${JSON.stringify(want)}`);
      }
    }
    for (const k of props.keys()) if (!listed.has(k)) out.push(`line ${t.line} (${t.keys}): ${k} is missing`);
  }
  return out;
}

test('each table of keys of the reference is its own object of its own schema: the keys, what is required, and the word of the judge', () => {
  const text = textOf('docs/reference.md');
  assert.deepEqual(keyTableProblems(text), []);
  const moved = text.replace('| `retire_when` | no | description | a text |\n', '').replace('| `timeout_s` | no | (none) |', '| `retire_when` | no | description | a text |\n| `timeout_s` | no | (none) |');
  assert.ok(keyTableProblems(moved).some((p) => p.includes('retire_when is not a key')) && keyTableProblems(moved).some((p) => p.includes('retire_when is missing')));
  const dropped = text.replace('| `owner` | yes | description | who answers for the guardrail |\n', '');
  assert.ok(keyTableProblems(dropped).some((p) => p.includes('guardrail): owner is missing')));
  const noVersion = text.replace(/(<!-- keys: baseline\.v2\.json# -->\n\| Key \| Required \| Meaning \|\n\|---\|---\|---\|\n\| `\$schema` \| no \| [^\n]*\n)\| `schema_version` \| yes \| `2` \|\n/, '$1');
  assert.notEqual(noVersion, text);
  assert.ok(keyTableProblems(noVersion).some((p) => p.includes('baseline.v2.json#): schema_version is missing')));
  assert.ok(keyTableProblems(text.replace('| `inputs` | when `after` is given |', '| `inputs` | yes |')).some((p) => p.includes('inputs is not required')));
  assert.ok(keyTableProblems(text.replace('| `review_required` | yes | coverage |', '| `review_required` | yes | (none) |')).some((p) => p.includes('Judge of review_required')));
  assert.ok(keyTableProblems(text.replace('| `engine` | kind `engine` |', '| `engine` | no |')).some((p) => p.includes('engine is required by one of its objects')));
  assert.ok(keyTableProblems(text.replace('| `commit` | failure |', '| `commit` | no |')).some((p) => p.includes('commit is required by one of its objects')));
  assert.ok(keyTableProblems(text.replace('## Environment', '| Key | Meaning |\n|---|---|\n| `x` | y |\n\n## Environment')).some((p) => p.includes('a table of keys without its line of keys')));
});

/**
 * The rows of the first table below a line of a section of the reference.
 * @param {string} text
 * @param {string} heading the line that starts the section
 * @returns {string[][]} the cells of each row, without the header and the rule
 */
function rowsBelow(text, heading) {
  const lines = text.split('\n');
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `the reference has ${heading}`);
  let i = start + 1;
  while (i < lines.length && !(lines[i] ?? '').startsWith('|')) i++;
  /** @type {string[][]} */
  const rows = [];
  for (let j = i + 2; j < lines.length && (lines[j] ?? '').startsWith('|'); j++) {
    const l = /** @type {string} */ (lines[j]);
    rows.push(l.slice(1, l.endsWith('|') ? -1 : undefined).split(/(?<!\\)\|/).map((c) => c.trim()));
  }
  return rows;
}

/** @param {string} cell @returns {string[]} the code spans of a cell */
const spans = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => /** @type {string} */ (m[1]));

/**
 * @param {string} text the text of docs/reference.md
 * @returns {string[]} every command of the usage text without its row in "Commands", every row that is no command, and every option that a row lacks or adds
 */
function commandRowProblems(text) {
  /** @type {Map<string, Set<string>>} */
  const rows = new Map();
  /** @type {string[]} */
  const out = [];
  for (const row of rowsBelow(text, '## Commands')) {
    const synopsis = /^`square2 (.+)`$/.exec(row[0] ?? '')?.[1];
    if (synopsis === undefined) {
      out.push(`a row without a call: ${row[0]}`);
      continue;
    }
    const words = synopsis.split(/\s+/);
    const name = GROUPS.has(/** @type {string} */ (words[0])) ? `${words[0]} ${words[1]}` : /** @type {string} */ (words[0]);
    if (!COMMANDS.has(name)) out.push(`a row of no command: ${name}`);
    const set = rows.get(name) ?? new Set();
    for (const m of synopsis.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) set.add(m[0]);
    rows.set(name, set);
  }
  for (const [command, options] of COMMAND_OPTIONS) {
    const listed = rows.get(command);
    if (listed === undefined) {
      out.push(`no row for ${command}`);
      continue;
    }
    for (const o of options) if (!['--root', '--help', '-h'].includes(o) && !listed.has(o)) out.push(`${command}: the row lacks ${o}`);
    for (const o of listed) if (!options.has(o)) out.push(`${command}: the row adds ${o}`);
  }
  return out;
}

/** The words of the column "Judge" for keys without a mark: rules that the judge fixes in its code. */
const FIXED_WORDS = ['by id', 'by field', 'rank', 'first proof free', '(none)'];

/** The legend of the column "Judge" as the reference states it: the meanings stand here, the words come from the code. */
const LEGEND = [
  ["description", "always: the text explains, it does not constrain"],
  ["coverage", "every entry of the old list is still covered by the new one: a glob by an equal glob, by `**`, by a literal directory followed by `/**`, or by a glob without braces and classes that matches the old literal path; another value by an equal value"],
  ["permissions", "the same in the other direction: every entry of the new list is covered by the old one"],
  ["minimum", "the number does not fall, and a truth value does not go from `true` to `false` (a missing value counts as 0)"],
  ["maximum", "the number does not rise (a missing value counts as no limit)"],
  ["ordered", "never: any change of the list, also of its order"],
  ["fixed-records", "never for the set of records: a record added or removed (by `id`) needs an approval; the fields of a record on both sides follow their own marks"],
  ["fixed-map", "never: any change of a key or of a value"],
  ["by-kind", "the records are compared by `kind`: removing one needs an approval, adding one is free; their fields follow their own marks"],
  ["added-obligation", "the value is set where there was none; a changed or removed value needs an approval"],
  ["active", "the new value is `active`"],
  ["fresh-inputs", "the new value is `out`, or the key is absent"],
  ["by id", "the records are compared by `id`: adding one is free, removing one needs an approval; their fields follow their own marks"],
  ["by field", "each field follows its own mark"],
  ["rank", "the state does not move to a lower rank (see \"States\")"],
  ["first proof free", "a proof is set where there was none; a changed or removed proof needs an approval"],
  ["(none)", "never: any change needs an approval"]
];

/** The codes whose line comes with exit 1, and the one with exit 0; every other code is exit 2. These sets stand here: the code gives the exit by the command, not by the code. */
const EXIT_ONE = ['S2-BASELINE-STALE', 'S2-EXCEPTION-EXPIRED', 'S2-POLICY', 'S2-REVIEW-CREDENTIALS', 'S2-REVIEW-INVALID'];
const EXIT_ZERO = ['S2-ADOPTION'];

/**
 * @param {string} text the text of docs/reference.md
 * @returns {string[]} every difference between the lists of the reference and the code that defines them
 */
function listProblems(text) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} what @param {Iterable<string>} listed @param {Iterable<string>} wanted */
  const same = (what, listed, wanted) => {
    const a = [...new Set(listed)].sort();
    const b = [...new Set(wanted)].sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  };
  same('built-in ids', rowsBelow(text, '### Built-in checks').flatMap((r) => spans(r[0] ?? '')), BUILTIN_IDS);
  same('engines', rowsBelow(text, '### Engines').flatMap((r) => spans(r[0] ?? '')), ENGINES);
  const env = new Map(rowsBelow(text, 'Names are compared without case. A check may add its own variables, for example `SQUARE2_ROOT` for').map((r) => [r[0] ?? '', spans(r[1] ?? '')]));
  const denied = /^\(\?:([^)]*)\)\|\^\(\?:([^)]*)\)$/.exec(DENIED_ENV.source);
  assert.ok(denied, `DENIED_ENV has the form (?:...)|^(?:...): ${DENIED_ENV.source}`);
  const holds = /** @type {string} */ (denied[1]).split('|');
  const starts = /** @type {string} */ (denied[2]).split('|');
  same('passes: the name', env.get('passes: the name') ?? [], ALLOWED_ENV);
  same('passes: a name that starts with', env.get('passes: a name that starts with') ?? [], ALLOWED_ENV_PREFIXES);
  same('never passes: a name that holds', env.get('never passes: a name that holds') ?? [], holds.filter((x) => !x.endsWith('$')));
  same('never passes: a name that ends with', env.get('never passes: a name that ends with') ?? [], holds.filter((x) => x.endsWith('$')).map((x) => x.slice(0, -1)));
  same('never passes: a name that starts with', env.get('never passes: a name that starts with') ?? [], starts.filter((x) => !x.endsWith('$')));
  same('never passes: the name', env.get('never passes: the name') ?? [], starts.filter((x) => x.endsWith('$')).map((x) => x.slice(0, -1)));
  const legend = rowsBelow(text, 'words are the `x-policy` marks of the schema, and a few rules of the judge for keys without a mark:');
  same('the words of the legend', legend.map((r) => r[0] ?? ''), [...MARKS, ...FIXED_WORDS]);
  for (const [word, meaning] of LEGEND) if (!legend.some((r) => r[0] === word && r[1] === meaning)) out.push(`the legend of ${word} is not: ${meaning}`);
  for (const row of rowsBelow(text, '## Diagnostic codes')) {
    const code = /^`\[(S2-[A-Z0-9-]+)\]`$/.exec(row[0] ?? '')?.[1] ?? '';
    const want = EXIT_ONE.includes(code) ? '1' : EXIT_ZERO.includes(code) ? '0' : '2';
    if (row[1] !== want) out.push(`${code}: exit ${row[1]}, not ${want}`);
  }
  return out;
}

test('the lists of the reference equal the code: commands and options, built-in ids, engines, the environment, the legend of the judge, the exit of each code', () => {
  const text = textOf('docs/reference.md');
  assert.deepEqual(commandRowProblems(text), []);
  assert.deepEqual(listProblems(text), []);
  const printed = printedCodes(sourceFiles(join(REPO, 'src')));
  for (const code of [...EXIT_ONE, ...EXIT_ZERO]) assert.ok(printed.has(code), code);
  assert.deepEqual(MARKS.filter((m) => FIXED_WORDS.includes(m)), []);
  const getRow = /^\| `square2 get <key>` \|[^\n]*\n/m;
  assert.ok(getRow.test(text));
  assert.ok(commandRowProblems(text.replace(getRow, '')).includes('no row for get'));
  assert.ok(commandRowProblems(text.replace('| `square2 check [--only <ids>] [--base <rev>] [--report <path>] [--format github] [--cache-report]` |', '| `square2 check [--only <ids>]` |')).includes('check: the row lacks --base'));
  assert.ok(listProblems(text.replace('| `[S2-BASELINE-STALE]` | 1 |', '| `[S2-BASELINE-STALE]` | 2 |')).some((p) => p.startsWith('S2-BASELINE-STALE: exit 2')));
  assert.ok(listProblems(text.replace('`npm_config_store_dir` |', '`npm_config_store_dir`, `GITHUB_TOKEN` |')).some((p) => p.startsWith('passes: the name')));
  assert.ok(listProblems(text.replace('| `ARCH-SYNC` |', '| `ARCH-BLOCK` |')).some((p) => p.startsWith('built-in ids')));
  assert.ok(listProblems(text.replace('| maximum | the number does not rise', '| maximum | the number does not fall')).some((p) => p.startsWith('the legend of maximum')));
});

/**
 * @param {string} doc
 * @param {string} text
 * @returns {string[]} the reference links of the prose (`[text][id]`, `[id][]`) without a definition, and the definitions (`[id]: target`) whose target does not resolve
 */
function referenceLinkProblems(doc, text) {
  const { prose } = splitCode(text);
  /** @type {Map<string, string>} */
  const defined = new Map();
  for (const m of prose.matchAll(/^ {0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/gm)) defined.set(/** @type {string} */ (m[1]).toLowerCase(), /** @type {string} */ (m[2]));
  /** @type {string[]} */
  const out = [];
  for (const m of prose.matchAll(/\[([^\]]+)\]\[([^\]]*)\]/g)) {
    const id = (/** @type {string} */ (m[2]) || /** @type {string} */ (m[1])).toLowerCase();
    if (!defined.has(id)) out.push(`${doc}: [${m[1]}][${m[2]}] has no definition`);
  }
  for (const [id, target] of defined) for (const b of brokenLinks(doc, `[${id}](${target})`)) out.push(`${b} (definition ${id})`);
  return out;
}

test('every reference link of the prose has a definition whose target resolves, and no document holds config.yml or --rev', () => {
  /** @type {string[]} */
  const found = [];
  for (const doc of DOCUMENTS) found.push(...referenceLinkProblems(doc, textOf(doc)));
  assert.deepEqual(found, []);
  assert.deepEqual(referenceLinkProblems('README.md', 'See [the guide][g].\n\n[g]: docs/nope.md\n'), ['README.md: docs/nope.md (definition g)']);
  assert.deepEqual(referenceLinkProblems('README.md', 'See [the guide][missing] and [docs/guide.md][].\n'), ['README.md: [the guide][missing] has no definition', 'README.md: [docs/guide.md][] has no definition']);
  assert.deepEqual(referenceLinkProblems('README.md', 'See [the guide][g].\n\n[g]: docs/guide.md#go-back\n'), []);
  const OLD = [/config\.ya?ml/i, /(?<![\w-])--rev(?![\w-])/i];
  /** @type {string[]} */
  const old = [];
  for (const doc of DOCUMENTS) for (const w of OLD) if (w.test(textOf(doc))) old.push(`${doc}: ${w.source}`);
  assert.deepEqual(old, []);
  for (const t of ['config.yml', 'check --base main --rev HEAD', 'CONFIG.YAML']) assert.ok(OLD.some((w) => w.test(t)), t);
});

/**
 * The environment variables that the source files read as a setting: `env.NAME` and `env['NAME']`
 * that are not the target of an assignment, the names that `ownFamilyEnv` is given, and the
 * credentials that `review guard-env` and `review run` look for.
 * @param {string[]} files
 * @returns {Set<string>}
 */
function envReads(files) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const f of files) {
    const file = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      /** @type {string | null} */
      let name = null;
      if (ts.isPropertyAccessExpression(node) && /(?:^|\.)env$/.test(node.expression.getText(file)) && /^[A-Z][A-Z0-9_]*$/.test(node.name.text)) name = node.name.text;
      if (ts.isElementAccessExpression(node) && /(?:^|\.)env$/.test(node.expression.getText(file)) && ts.isStringLiteral(node.argumentExpression)) name = node.argumentExpression.text;
      const assigned = node.parent !== undefined && ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      if (name !== null && !assigned) out.add(name);
      if (ts.isCallExpression(node) && node.expression.getText(file) === 'ownFamilyEnv') for (const a of node.arguments) if (ts.isStringLiteral(a)) out.add(a.text);
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  for (const n of CREDENTIAL_VARS) out.add(n);
  return out;
}

/** A variable that `src/` reads and that the reference leaves out, with the reason: it stands here because no code can say it. */
const ENV_LEFT_OUT = new Map([['RUNNER_TEMP', 'only a library function of the review reads it when it is given no output directory, and the command line always gives one']]);

/** The exit codes of each command, as the column "Exit" of the reference gives them. This table stands here: the code gives each exit at the place where the command ends. */
const COMMAND_EXITS = {
  check: '012', judge: '012', selftest: '02', generate: '012', explain: '02', impact: '012', journeys: '02', ledger: '012', replay: '02',
  'baseline show': '02', 'baseline shrink': '02', 'baseline grow': '02', 'exceptions lint': '012', archive: '012', get: '012', vendor: '02',
  'review prepare': '02', 'review run': '012', 'review validate': '012', 'review publish': '012', 'review guard-env': '012', budget: '02', 'publish-gate': '02',
};

/**
 * @param {string} text the text of docs/reference.md
 * @returns {string[]} every difference of the exits of the commands, of the variables, of the rows of the environment and of the legend of the judge
 */
function moreListProblems(text) {
  /** @type {string[]} */
  const out = [];
  /** @type {Map<string, Set<string>>} */
  const exits = new Map();
  for (const row of rowsBelow(text, '## Commands')) {
    const synopsis = /^`square2 (.+)`$/.exec(row[0] ?? '')?.[1] ?? '';
    const words = synopsis.split(/\s+/);
    const name = GROUPS.has(/** @type {string} */ (words[0])) ? `${words[0]} ${words[1]}` : /** @type {string} */ (words[0]);
    const set = exits.get(name) ?? new Set();
    for (const m of (row[row.length - 1] ?? '').matchAll(/(?<![\w.])[012](?![\w.])/g)) set.add(m[0]);
    exits.set(name, set);
  }
  for (const [command, want] of Object.entries(COMMAND_EXITS)) {
    const got = [...(exits.get(command) ?? [])].sort().join('');
    if (got !== want) out.push(`exit of ${command}: ${got}, not ${want}`);
  }
  for (const c of exits.keys()) if (!Object.hasOwn(COMMAND_EXITS, c)) out.push(`exit of ${c}: no such command in the test`);
  const listed = rowsBelow(text, '## Environment').flatMap((r) => spans(r[0] ?? ''));
  const read = [...envReads(sourceFiles(join(REPO, 'src')))].filter((n) => !ENV_LEFT_OUT.has(n));
  const a = [...new Set(listed)].sort();
  const b = [...new Set(read)].sort();
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`variables: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  const rules = rowsBelow(text, 'Names are compared without case. A check may add its own variables, for example `SQUARE2_ROOT` for').map((r) => r[0] ?? '');
  const wantRules = ['passes: the name', 'passes: a name that starts with', 'never passes: a name that holds', 'never passes: a name that ends with', 'never passes: a name that starts with', 'never passes: the name'];
  if (JSON.stringify(rules) !== JSON.stringify(wantRules)) out.push(`the rows of the environment are ${JSON.stringify(rules)}`);
  const words = rowsBelow(text, 'words are the `x-policy` marks of the schema, and a few rules of the judge for keys without a mark:').map((r) => r[0] ?? '');
  for (const w of new Set(words)) if (words.filter((x) => x === w).length > 1) out.push(`the legend has ${w} twice`);
  return out;
}

test('the exits of the commands, the variables that src/ reads, the rows of the environment and the legend of the judge, each exactly once', () => {
  const text = textOf('docs/reference.md');
  assert.deepEqual(moreListProblems(text), []);
  const read = envReads(sourceFiles(join(REPO, 'src')));
  for (const n of ['SQUARE2_TYPESCRIPT', 'GITHUB_API_URL', 'GITHUB_RUN_ID', 'SQ2_REVIEW_MODEL', 'GH_TOKEN', ...ENV_LEFT_OUT.keys()]) assert.ok(read.has(n), n);
  assert.ok(!read.has('CODEX_HOME') && !read.has('NODE_OPTIONS'));
  assert.ok(moreListProblems(text.replace('exits 1 when `GITHUB_TOKEN`, `GH_TOKEN` or `ACTIONS_RUNTIME_TOKEN` is set | 0, 1, 2 |', 'exits 1 when `GITHUB_TOKEN`, `GH_TOKEN` or `ACTIONS_RUNTIME_TOKEN` is set | 0, 2 |')).includes('exit of review guard-env: 02, not 012'));
  assert.ok(moreListProblems(text.replace('| 0, 1 a generator failed, a path was refused', '| 0, 2 a generator failed, a path was refused').replace('(a problem of its markers), 2 |', '(a problem of its markers) |')).some((p) => p.startsWith('exit of generate')));
  assert.ok(moreListProblems(text.replace(/^\| `SQUARE2_CODEX_BIN` \|[^\n]*\n/m, '')).some((p) => p.startsWith('variables:')));
  assert.ok(moreListProblems(text.replace('| never passes: the name |', '| passes: a name that ends with | `GITHUB_TOKEN` |\n| never passes: the name |')).some((p) => p.startsWith('the rows of the environment')));
  assert.ok(moreListProblems(text.replace('| maximum | the number does not rise', '| maximum | the number may rise |\n| maximum | the number does not rise')).includes('the legend has maximum twice'));
});

test('the checks of paths, of calls in prose and of the old words also close their gaps', () => {
  for (const bad of ['`.github/workflows/square2-judges.yml`', '`.githooks/prepush`', '`tools/square2/template/consumer/`', '`.square2/review-contxt.md`', '`.github/workflows/square2-nope.yml`', '`././src/nope.mjs`', '`src/base/nonexistent-*.mjs`']) {
    assert.equal(missingPaths(bad).length, 1, bad);
  }
  assert.deepEqual(missingPaths('`.github/workflows/square2-judge.yml`, `.githooks/pre-push`, `tools/square2/templates/consumer/`, `.square2/review-context.md`, `.square2/decisions.md`, `src/base/*.mjs`, `.github/workflows/square2-*.yml`'), []);
  assert.deepEqual(callProblems('Run the self-test (square2 selftest --bogus).'), ['selftest --bogus (in prose)']);
  assert.deepEqual(callProblems('```sh\nnode tools/square2/bin/square2.mjs --bogus\n```\n'), ['square2 --bogus (in node tools/square2/bin/square2.mjs --bogus)']);
  assert.deepEqual(callProblems('Run `square2 --help` or square2 check --only S2-X.'), []);
  const OLD = [/square2-dir/i];
  for (const doc of DOCUMENTS) for (const w of OLD) assert.ok(!w.test(textOf(doc)), `${doc}: ${w.source}`);
  assert.ok(OLD.some((w) => w.test('check --square2-dir x')));
});

/** The bare file names that the documents may name: of the repository, of the starter, of the fixed files of a consumer, and the names that the starter README, the templates and the usage text give. */
const KNOWN_NAMES = (() => {
  const texts = [STARTER_README, USAGE, ...filesBelow(STARTER).filter((f) => f.endsWith('.yml') || f === '.githooks/pre-push').map((f) => readFileSync(join(STARTER, f), 'utf8'))].join('\n');
  const named = [...texts.matchAll(/[\w.-]+\.(?:ya?ml|json|jsonl|md|mjs|cjs|js|ts)\b/g)].map((m) => m[0]);
  return new Set([...GLOB_FILES, ...named].map((f) => f.split('/').pop()));
})();

/**
 * @param {string} text
 * @returns {string[]} the bare file names of the code spans of a text that no file and no starter text has
 */
function unknownNames(text) {
  /** @type {string[]} */
  const out = [];
  for (const code of codeOf(text)) {
    if (/^[\w.-]+\.(?:ya?ml|json|jsonl|md|mjs|cjs|js|ts)$/.test(code) && !KNOWN_NAMES.has(code)) out.push(code);
  }
  return out;
}

test('every bare file name that a document names in a code span is a file of the repository or of the starter, or a name that the starter or the usage text gives', () => {
  /** @type {string[]} */
  const unknown = [];
  for (const doc of DOCUMENTS) for (const n of unknownNames(textOf(doc))) unknown.push(`${doc}: ${n}`);
  assert.deepEqual(unknown, []);
  assert.deepEqual(unknownNames('Keep `square2-judges.yml` and `square2-judge.yml`, `policy.json`, `eslint.config.mjs`.'), ['square2-judges.yml']);
});
