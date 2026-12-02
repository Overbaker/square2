import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonicalStringify, compareStrings } from '../base/canonical-json.mjs';
import { today as clockToday } from '../base/clock.mjs';
import { ToolError, formatDiagnostic } from '../base/diagnostics.mjs';
import { sha256Hex } from '../base/fingerprint.mjs';
import { GitError, convertedLineEnds, listFiles, listIndex, quotedPathspec, runGit, topLevel } from '../base/git.mjs';
import { gitEnding, noticeGit } from '../base/notices.mjs';
import { globProblem } from '../base/glob.mjs';
import { declaredEnvProblem } from '../base/process.mjs';
import { validate } from '../base/schema.mjs';
import { globProblems, provenanceEntries, structureProblems } from './architecture.mjs';
import {
  MAX_DEPTH, canonicalProblem, emptyBaseline, parseApprovals, parseBaseline, parseExceptions, parseJson, sortRecords, valueDepth,
} from './evidence.mjs';
import { duplicateIdProblems, guardrailProblems, runs, sortGuardrails } from './guardrails.mjs';
import { anchorProblem, commitProblem, proofContext, proofProblems, requireFullHistory } from './proof.mjs';

/** @typedef {import('./guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('./architecture.mjs').Architecture} Architecture */
/** @typedef {import('../base/schema.mjs').SchemaObject} SchemaObject */

/**
 * @typedef {object} Model
 * @property {string} root
 * @property {Record<string, any>} policy
 * @property {Guardrail[]} guardrails sorted by id, from both guardrail files
 * @property {Architecture | null} architecture
 * @property {Record<string, any> | null} review
 * @property {{ baseline: import('./evidence.mjs').Baseline, exceptions: import('./evidence.mjs').Exception[], approvals: import('./evidence.mjs').Approval[] }} evidence
 * @property {{ version: string, commit: string, tree_sha256: string } | null} lock
 * @property {string} digest sha256 of the canonical JSON of { policy, guardrails, architecture }
 * @property {string[]} diagnostics non-empty: exit 2, nothing runs
 */

export const MODEL_FILES = Object.freeze({
  policy: '.square2/policy.json',
  guardrails: '.square2/guardrails.json',
  generated: '.square2/guardrails.generated.json',
  architecture: '.square2/architecture.json',
  review: '.square2/review.json',
  baseline: '.square2/baseline.json',
  exceptions: '.square2/exceptions.json',
  approvals: '.square2/approvals.json',
  lock: '.square2/lock.json',
});

/** @typedef {keyof typeof MODEL_FILES} ModelFileKey */
/** @typedef {Partial<Record<ModelFileKey, string | null>>} ModelTexts */

export const MODEL_DIR = '.square2';
export const FIXTURES_DIR = '.square2/fixtures';
export const SCHEMA_URL = new URL('../../schemas/model.v2.json', import.meta.url);

const REQUIRED = /** @type {const} */ (['policy', 'guardrails']);
const INSTEAD = Object.freeze({
  missing: 'create the file; schemas/model.v2.json describes it',
  json: 'write the file as strict JSON, without comments',
  canonical: 'format it as JSON with two-space indentation, LF line ends, one final newline and records sorted by id',
  schema: 'fix the entry so that it matches schemas/model.v2.json',
  guardrail: 'fix the guardrail record; schemas/model.v2.json and docs/reference.md describe it',
  evidence: 'fix the entry so that it matches its schema under schemas/',
  exceptions: 'give every exception id, guardrail (in enforce), a narrow scope, reason, owner, adr and created_at/expires_at within max_exception_ttl_days',
  architecture: 'fix the architecture entry or the entry it names',
  glob: 'fix the glob or path, or remove it',
  env: 'remove the name from env: a variable that the denied pattern matches (a token, a key, a GitHub or Actions variable, NODE_OPTIONS) never reaches a started program; pass such a value to the program another way',
  envUndeclarable: 'remove the name from env: a variable that changes how a program loads code, which shell runs its scripts, which certificates it trusts or which credentials it uses (LD_*, DYLD_*, GIT_*, PNPM_CONFIG_*, NPM_CONFIG_*, YARN_*, NODE_PATH, the options of Java, Perl and Ruby, NODE_EXTRA_CA_CERTS, SSH_AUTH_SOCK, NETRC, KUBECONFIG, or the word API_KEY, ACCESS_KEY, PRIVATE, AUTH, COOKIE or BEARER) is no setting of a test run; set it in the command itself if a program needs it',
  fixtures: 'add the fixture trees .square2/fixtures/<id>/bad (the check must fire) and .square2/fixtures/<id>/good (it must not)',
  proof: 'give the guardrail a decision proof (<file>#<id> with a line <a id="<id>"></a> in a tracked file of policy.anchors) or a failure proof (a commit of the history of HEAD and a tracked replay report)',
  provenance: 'anchor the decision with an <a id> line in a tracked file of policy.anchors, or name an ancestor of HEAD',
  git: 'run it inside a git work tree',
  file: 'make it a regular file that git tracks or may track, inside the repository',
});

/** @type {SchemaObject | null} */
let modelSchema = null;

/** @returns {SchemaObject} */
function schema() {
  modelSchema ??= /** @type {SchemaObject} */ (JSON.parse(readFileSync(SCHEMA_URL, 'utf8')));
  return modelSchema;
}

/**
 * @param {string} name a definition of schemas/model.v2.json
 * @returns {SchemaObject}
 */
function definition(name) {
  return /** @type {SchemaObject} */ (/** @type {Record<string, unknown>} */ (schema().$defs)[name]);
}

/**
 * The canonical text of a model file: two-space indentation, LF line ends, one final newline and
 * every list of records sorted by id, except inside the free data of `check.options` and
 * `extension`. Key order is kept. A value that nests deeper than MAX_DEPTH levels, that holds
 * itself, or that JSON cannot hold (a function or a symbol anywhere, a BigInt, a number that is not
 * finite, an object that is neither a plain object nor an array, undefined outside an object
 * property) is refused with the reason.
 * @param {unknown} value
 * @returns {string}
 */
export function formatModelFile(value) {
  if (valueDepth(value) > MAX_DEPTH) throw new RangeError(`the value nests deeper than ${MAX_DEPTH} levels or holds itself`);
  const reason = unheldReason(value);
  if (reason !== null) throw new TypeError(`JSON cannot hold the value: ${reason}`);
  let text;
  try {
    text = JSON.stringify(sortRecords(value), null, 2);
  } catch (err) {
    throw new TypeError(`JSON cannot hold the value (${err instanceof Error ? err.message : String(err)})`);
  }
  return `${text}\n`;
}

/**
 * Why JSON cannot hold the value, or null. Read without recursion; the value nests at most
 * MAX_DEPTH levels and does not hold itself. An `undefined` property of a plain object is left out
 * as JSON leaves it out.
 * @param {unknown} value
 * @returns {string | null}
 */
function unheldReason(value) {
  /** @type {Set<object>} */
  const seen = new Set();
  /** @type {Array<{ v: unknown, inObject: boolean }>} */
  const stack = [{ v: value, inObject: false }];
  while (stack.length > 0) {
    const { v, inObject } = /** @type {{ v: unknown, inObject: boolean }} */ (stack.pop());
    if (v === undefined) {
      if (!inObject) return 'it holds undefined outside an object property';
      continue;
    }
    if (typeof v === 'function' || typeof v === 'symbol') return `it holds a ${typeof v}`;
    if (typeof v === 'bigint') return 'it holds a BigInt';
    if (typeof v === 'number' && !Number.isFinite(v)) return 'it holds a number that is not finite';
    if (v === null || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) stack.push({ v: item, inObject: false });
      continue;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return `it holds an object that is neither a plain object nor an array (${proto?.constructor?.name ?? 'unknown'})`;
    for (const key of Reflect.ownKeys(v)) {
      if (typeof key === 'symbol') return 'it holds a symbol';
      stack.push({ v: /** @type {Record<string, unknown>} */ (v)[key], inObject: true });
    }
  }
  return null;
}

/**
 * Whether a string or a key of a parsed JSON document holds U+0000. Read without recursion.
 * @param {unknown} doc
 * @returns {boolean}
 */
function holdsNul(doc) {
  /** @type {unknown[]} */
  const stack = [doc];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      if (v.includes('\0')) return true;
    } else if (v !== null && typeof v === 'object') {
      for (const [key, child] of Object.entries(v)) {
        if (key.includes('\0')) return true;
        stack.push(child);
      }
    }
  }
  return false;
}

/**
 * SHA-256 of the canonical JSON of the policy, the guardrails (sorted by id) and the architecture.
 * The key `$schema` of the policy and of the architecture does not count.
 * @param {{ policy: unknown, guardrails: ReadonlyArray<{ id: string }>, architecture?: unknown }} model
 * @returns {string}
 */
export function modelDigest({ policy, guardrails, architecture }) {
  const sorted = [...guardrails].sort((a, b) => compareStrings(a.id, b.id));
  return sha256Hex(canonicalStringify({ policy: withoutSchema(policy), guardrails: sorted, architecture: withoutSchema(architecture ?? null) }));
}

/**
 * @param {unknown} doc
 * @returns {unknown} the document without its top-level key `$schema`
 */
function withoutSchema(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  return Object.fromEntries(Object.entries(doc).filter(([key]) => key !== '$schema'));
}

/**
 * @param {Record<string, any>} policy a schema-valid policy
 * @returns {Record<string, any>} the policy with the defaults of the schema
 */
function withDefaults(policy) {
  const props = /** @type {Record<string, { default?: unknown }>} */ (definition('policy').properties);
  /** @type {Record<string, any>} */
  const out = { ...policy };
  for (const [key, spec] of Object.entries(props)) {
    if (out[key] === undefined && spec.default !== undefined) out[key] = structuredClone(spec.default);
  }
  return out;
}

/**
 * @typedef {object} Parsed
 * @property {Record<string, any>} policy
 * @property {boolean} policyOk
 * @property {boolean} globsOk every glob of the policy compiles
 * @property {Guardrail[]} guardrails
 * @property {Architecture | null} architecture
 * @property {Record<string, any> | null} review
 * @property {Model['evidence']} evidence
 * @property {Model['lock']} lock
 * @property {Map<string, string>} fileOf the guardrail file of each id
 * @property {string[]} diagnostics
 */

/**
 * Parse and check the texts of the fixed files: JSON, canonical form, schema, record rules and
 * evidence. Nothing here reads the disk or git.
 * @param {ModelTexts} texts null or missing: the file does not exist
 * @param {{ today?: string, converted?: ReadonlySet<string>, unusable?: ReadonlySet<string> }} [opts] converted: paths whose
 * line ends the checkout converted; unusable: paths that exist but whose content may not be used (they are not missing)
 * @returns {Parsed}
 */
export function readModelTexts(texts, opts = {}) {
  const today = opts.today ?? clockToday();
  const converted = opts.converted ?? new Set();
  const unusable = opts.unusable ?? new Set();
  /** @type {string[]} */
  const diagnostics = [];
  /** @param {string} file @param {string} message @param {string} instead */
  const fail = (file, message, instead) => diagnostics.push(formatDiagnostic('S2-MODEL', `${file} ${message}`, instead));
  /** @type {Partial<Record<ModelFileKey, any>>} */
  const docs = {};
  for (const key of /** @type {ModelFileKey[]} */ (Object.keys(MODEL_FILES))) {
    const file = MODEL_FILES[key];
    let text = texts[key];
    if (text === undefined || text === null) {
      if (REQUIRED.includes(/** @type {any} */ (key)) && !unusable.has(file)) fail(file, 'is missing', INSTEAD.missing);
      continue;
    }
    if (converted.has(file)) {
      diagnostics.push(formatDiagnostic('S2-EOL', `${file} has CRLF line ends in the work tree but LF in the index, so a byte comparison cannot judge it`, `check out with LF line ends (git config core.autocrlf false, then git checkout -- ${quotedPathspec(file)})`));
      text = text.replace(/\r\n/g, '\n');
    }
    const parsed = parseJson(text);
    if (parsed.error) {
      fail(file, parsed.error.reason === 'syntax' ? `cannot be read as JSON: ${parsed.error.message}` : parsed.error.message, parsed.error.reason === 'syntax' ? INSTEAD.json : INSTEAD.schema);
      continue;
    }
    if (holdsNul(parsed.doc)) {
      fail(file, 'holds the character U+0000 (written as its JSON escape), which no argument of a program can hold', INSTEAD.schema);
      continue;
    }
    const problem = canonicalProblem(text, parsed.doc);
    if (problem) fail(file, problem, INSTEAD.canonical);
    docs[key] = parsed.doc;
  }

  /**
   * @param {ModelFileKey} key
   * @param {string} def
   * @returns {import('../base/schema.mjs').SchemaError[] | null} null when the file is absent or unreadable
   */
  const schemaErrors = (key, def) => {
    if (docs[key] === undefined) return null;
    const errors = validate(docs[key], { $ref: `#/$defs/${def}` }, schema());
    for (const e of errors) fail(MODEL_FILES[key], `${e.pointer || '/'} ${e.message}`, INSTEAD.schema);
    return errors;
  };

  const policyErrors = schemaErrors('policy', 'policy');
  const policyOk = policyErrors !== null && policyErrors.length === 0;
  const policy = policyOk ? withDefaults(docs.policy) : (docs.policy && typeof docs.policy === 'object' ? docs.policy : {});
  /**
   * @param {string} file
   * @param {string} field
   * @param {unknown} globs
   * @returns {boolean} whether every glob compiles
   */
  const compiles = (file, field, globs) => {
    let ok = true;
    for (const glob of Array.isArray(globs) ? globs : []) {
      const problem = globProblem(glob);
      if (problem === null) continue;
      ok = false;
      fail(file, `${field} glob ${JSON.stringify(glob)} is malformed: ${problem}`, INSTEAD.glob);
    }
    return ok;
  };
  let globsOk = true;
  if (policyOk) {
    for (const field of ['protected', 'anchors', 'generated']) {
      if (!compiles(MODEL_FILES.policy, field, policy[field])) globsOk = false;
    }
    for (const name of Array.isArray(policy.env) ? policy.env : []) {
      const problem = declaredEnvProblem(String(name));
      if (problem) fail(MODEL_FILES.policy, `env names ${name}, ${problem.why}`, problem.denied ? INSTEAD.env : INSTEAD.envUndeclarable);
    }
  }

  /** @type {Array<{ file: string, guardrails: Guardrail[] }>} */
  const sources = [];
  for (const key of /** @type {const} */ (['guardrails', 'generated'])) {
    const errors = schemaErrors(key, 'guardrails');
    if (errors === null) continue;
    const list = docs[key]?.guardrails;
    if (!Array.isArray(list)) continue;
    const bad = new Set(errors.map((e) => /^\/guardrails\/(\d+)/.exec(e.pointer)?.[1]).filter((i) => i !== undefined).map(Number));
    if (errors.some((e) => !/^\/guardrails\/\d+/.test(e.pointer))) continue;
    sources.push({ file: MODEL_FILES[key], guardrails: list.filter((_, i) => !bad.has(i)) });
  }
  for (const { file, guardrails } of sources) {
    for (const g of guardrails) for (const problem of guardrailProblems(g)) fail(file, problem, INSTEAD.guardrail);
  }
  for (const problem of duplicateIdProblems(sources)) fail('.square2', problem, INSTEAD.guardrail);
  const guardrails = sortGuardrails(sources.flatMap((s) => s.guardrails));

  const archErrors = schemaErrors('architecture', 'architecture');
  const architecture = archErrors !== null && archErrors.length === 0 ? /** @type {Architecture} */ (docs.architecture) : null;
  if (architecture) {
    for (const problem of structureProblems(architecture, { files: [], tracked: [], guardrails })) fail(MODEL_FILES.architecture, problem, INSTEAD.architecture);
  }
  const reviewErrors = schemaErrors('review', 'review');
  const review = reviewErrors !== null && reviewErrors.length === 0 ? docs.review : null;
  if (review) for (const field of ['exclude', 'risk_paths']) compiles(MODEL_FILES.review, field, review[field]);
  const lockErrors = schemaErrors('lock', 'lock');
  const lock = lockErrors !== null && lockErrors.length === 0 ? docs.lock : null;

  /** @type {Model['evidence']} */
  const evidence = { baseline: emptyBaseline(), exceptions: [], approvals: [] };
  const evidenceText = (/** @type {ModelFileKey} */ key) => {
    const t = texts[key];
    return t === undefined || t === null ? null : converted.has(MODEL_FILES[key]) ? t.replace(/\r\n/g, '\n') : t;
  };
  const baselineText = docs.baseline === undefined ? null : evidenceText('baseline');
  if (baselineText !== null) {
    const parsed = parseBaseline(baselineText);
    evidence.baseline = parsed.baseline;
    for (const p of parsed.problems) fail(MODEL_FILES.baseline, p, INSTEAD.evidence);
  }
  const exceptionsText = docs.exceptions === undefined ? null : evidenceText('exceptions');
  if (exceptionsText !== null) {
    const ttl = Number.isInteger(policy.max_exception_ttl_days) ? policy.max_exception_ttl_days : Number.MAX_SAFE_INTEGER;
    const parsed = parseExceptions(exceptionsText, { guardrails, today, maxTtlDays: ttl });
    evidence.exceptions = parsed.exceptions;
    for (const p of parsed.problems) fail(MODEL_FILES.exceptions, p, INSTEAD.exceptions);
  }
  const approvalsText = docs.approvals === undefined ? null : evidenceText('approvals');
  if (approvalsText !== null) {
    const parsed = parseApprovals(approvalsText);
    evidence.approvals = parsed.approvals;
    for (const p of parsed.problems) fail(MODEL_FILES.approvals, p, INSTEAD.evidence);
  }
  const fileOf = new Map(sources.flatMap((s) => s.guardrails.map((g) => /** @type {[string, string]} */ ([g.id, s.file]))));
  return { policy, policyOk, globsOk, guardrails, architecture, review, evidence, lock, fileOf, diagnostics };
}

/**
 * @param {string} root
 * @param {Parsed} parsed
 * @returns {Model}
 */
function finish(root, parsed) {
  const { policy, guardrails, architecture, review, evidence, lock } = parsed;
  return {
    root,
    policy,
    guardrails,
    architecture,
    review,
    evidence,
    lock,
    digest: modelDigest({ policy, guardrails, architecture }),
    diagnostics: [...new Set(parsed.diagnostics)].sort(compareStrings),
  };
}

/** @typedef {{ kind: 'absent' } | { kind: 'file' } | { kind: 'directory' } | { kind: 'other' } | { kind: 'unreadable', code: string }} PathState */

/**
 * What a path is, read without following a link at its own name and without opening it.
 * @param {string} abs
 * @returns {PathState}
 */
function pathState(abs) {
  try {
    const st = lstatSync(abs);
    return st.isFile() ? { kind: 'file' } : st.isDirectory() ? { kind: 'directory' } : { kind: 'other' };
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code ?? 'error';
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unreadable', code };
  }
}

/**
 * @param {string} abs
 * @returns {{ text: string } | { code: string }}
 */
function readText(abs) {
  try {
    return { text: readFileSync(abs, 'utf8') };
  } catch (err) {
    return { code: /** @type {NodeJS.ErrnoException} */ (err).code ?? 'error' };
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean} whether both name the same directory, compared by real path
 */
function sameDirectory(a, b) {
  try {
    return realpathSync.native(resolve(a)) === realpathSync.native(resolve(b));
  } catch {
    return false;
  }
}

/**
 * Read the fixed model files of the work tree at `root` and check them: the checks of
 * readModelTexts, the fixtures of every engine guardrail that runs, the globs against the listed
 * files, the structure of the architecture, its provenance and the proof of every guardrail that
 * runs. `.square2` is looked at first, without following a link: when it is no directory, that is
 * the one line and no fixed file is opened. Inside git, a fixed file that git does not list is
 * refused before it is opened. A git command that fails is one line and the checks that need git
 * do not run. A shallow clone that a proof needs is `[S2-HISTORY]` (thrown).
 * @param {string} root
 * @param {{ today?: string, notice: (line: string) => void }} opts `notice` gets what a failed git command printed
 * @returns {Promise<Model>}
 */
export async function loadModel(root, opts) {
  const { today, notice } = opts ?? {};
  /** @type {ModelTexts} */
  const texts = {};
  /** @type {Set<string>} */
  const unusable = new Set();
  /** @type {string[]} */
  const extra = [];
  /** @param {string} file @param {string} message @param {string} instead */
  const fail = (file, message, instead) => extra.push(formatDiagnostic('S2-MODEL', `${file} ${message}`, instead));
  /** @param {Parsed} parsed */
  const done = (parsed) => finish(root, { ...parsed, diagnostics: [...parsed.diagnostics, ...extra] });
  const dir = pathState(join(root, MODEL_DIR));
  if (dir.kind === 'file' || dir.kind === 'other' || dir.kind === 'unreadable') {
    if (dir.kind === 'unreadable') fail(MODEL_DIR, `cannot be read (${dir.code})`, INSTEAD.file);
    else fail(MODEL_DIR, 'is not a directory', 'make .square2 a directory that holds the model files');
    return done(readModelTexts({}, { today, unusable: new Set([MODEL_DIR, ...Object.values(MODEL_FILES)]) }));
  }
  /** @param {unknown} err */
  const gitFailed = (err) => {
    if (!(err instanceof GitError)) throw err;
    noticeGit(notice, 'reading the model', err, [root]);
    fail('.', `cannot be read by git (${gitEnding(err)})`, 'repair the repository until git status works, then run again');
  };
  const top = await topLevel(root);
  const inGit = top !== null && sameDirectory(root, top);
  let gitOk = inGit;
  /** @type {string[]} */
  let files = [];
  /** @type {Map<string, import('../base/git.mjs').IndexEntry>} */
  let index = new Map();
  if (inGit) {
    try {
      files = await listFiles(root);
      index = await listIndex(root);
    } catch (err) {
      gitFailed(err);
      gitOk = false;
    }
  }
  const listed = new Set(files);
  for (const key of /** @type {ModelFileKey[]} */ (Object.keys(MODEL_FILES))) {
    const file = MODEL_FILES[key];
    const state = pathState(join(root, file));
    if (state.kind === 'absent') continue;
    unusable.add(file);
    if (state.kind === 'directory' || state.kind === 'other') fail(file, 'is not a regular file', INSTEAD.file);
    else if (state.kind === 'unreadable') fail(file, `cannot be read (${state.code})`, INSTEAD.file);
    else if (gitOk && !listed.has(file)) fail(file, 'is ignored by git or is no regular file inside the repository', INSTEAD.file);
    else {
      const read = readText(join(root, file));
      if ('code' in read) fail(file, `cannot be read (${read.code})`, INSTEAD.file);
      else {
        texts[key] = read.text;
        unusable.delete(file);
      }
    }
  }
  if (!gitOk) {
    if (top === null) fail('.', 'is not inside a git work tree, so globs and proofs cannot be judged', INSTEAD.git);
    else if (!inGit) fail('.', 'is not the top level of its git work tree', 'run it at the top level of the work tree');
    return done(readModelTexts(texts, { today, unusable }));
  }
  /** @type {Set<string>} */
  let converted = new Set();
  try {
    converted = new Set(await convertedLineEnds(root, Object.values(MODEL_FILES).filter((p) => index.has(p) && listed.has(p))));
  } catch (err) {
    gitFailed(err);
    return done(readModelTexts(texts, { today, unusable }));
  }
  const parsed = readModelTexts(texts, { today, converted, unusable });
  const { policy, policyOk, globsOk, guardrails, architecture, fileOf } = parsed;
  const fileOfId = (/** @type {string} */ id) => fileOf.get(id) ?? MODEL_FILES.guardrails;
  for (const g of guardrails) {
    if (g.kind !== 'engine' || !runs(g)) continue;
    for (const side of ['bad', 'good']) {
      const fixtures = `${FIXTURES_DIR}/${g.id}/${side}`;
      if (!files.some((f) => f.startsWith(`${fixtures}/`))) fail(fileOfId(g.id), `guardrail ${g.id} is in ${g.state} without the fixture directory ${fixtures}`, INSTEAD.fixtures);
    }
  }
  if (architecture) {
    for (const problem of structureProblems(architecture, { files, tracked: [...index.keys()], guardrails })) fail(MODEL_FILES.architecture, problem, INSTEAD.architecture);
  }
  if (policyOk && globsOk) {
    for (const problem of globProblems(null, policy, files)) fail(MODEL_FILES.policy, problem, INSTEAD.glob);
    if (architecture) for (const problem of globProblems(architecture, {}, files)) fail(MODEL_FILES.architecture, problem, INSTEAD.glob);
    try {
      const ctx = proofContext(root, { index, anchors: policy.anchors });
      for (const g of guardrails) {
        for (const problem of await proofProblems(ctx, [g])) fail(fileOfId(g.id), problem, INSTEAD.proof);
      }
      if (architecture) {
        const entries = provenanceEntries(architecture);
        if (entries.some(([, e]) => e.failure_commit)) await requireFullHistory(root);
        for (const [where, e] of entries) {
          const anchor = e.decided_by ? anchorProblem(root, index, e.decided_by, policy.anchors) : null;
          if (anchor) fail(MODEL_FILES.architecture, `${where} decided_by ${anchor}`, INSTEAD.provenance);
          const commit = e.failure_commit ? await commitProblem(ctx, e.failure_commit) : null;
          if (commit) fail(MODEL_FILES.architecture, `${where} failure_commit ${commit}`, INSTEAD.provenance);
        }
      }
    } catch (err) {
      gitFailed(err);
    }
  }
  return done(parsed);
}

/**
 * Read the fixed model files as blobs of the commit or tree `rev`, never from the work tree. An
 * entry that is not a regular file is `[S2-MODEL]` and its content is not used. When `.square2` is
 * no directory (a link, a file, a submodule) the model is present with `[S2-MODEL] .square2 is not a
 * directory`. `present` is false when `.square2/policy.json` does not exist at `rev`, in any form.
 * A root or revision that git cannot read is `[S2-HISTORY]`. The model has the checks of
 * readModelTexts (JSON, canonical form, schema, record rules, evidence) and the structure of the
 * architecture. It does not check what needs a work tree: the fixture directories, the globs
 * against files, and the content of a proof (the anchor line, the replay report, the commit).
 * @param {string} root
 * @param {string} rev
 * @param {{ today?: string }} [opts]
 * @returns {Promise<{ present: false, model: null } | { present: true, model: Model }>}
 */
export async function loadModelAt(root, rev, { today } = {}) {
  const instead = 'name a commit of this repository and fetch it first';
  /** @param {string[]} args @returns {Promise<import('../base/git.mjs').GitResult | null>} */
  const gitOrNull = async (args) => {
    try {
      return await runGit(root, args);
    } catch {
      return null;
    }
  };
  if (typeof rev !== 'string') throw new ToolError('S2-HISTORY', `the revision is no text (it is of type ${rev === null ? 'null' : typeof rev})`, instead);
  const resolved = rev.startsWith('-') ? null : await gitOrNull(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{tree}`]);
  if (resolved === null || resolved.code !== 0) throw new ToolError('S2-HISTORY', `revision ${JSON.stringify(rev)} does not name a commit or a tree`, instead);
  const tree = resolved.stdout.trim();
  const listing = await gitOrNull(['ls-tree', '-z', '--full-tree', tree, '--', MODEL_DIR, ...Object.values(MODEL_FILES)]);
  if (listing === null || listing.code !== 0) throw new ToolError('S2-HISTORY', `revision ${JSON.stringify(rev)} cannot be read`, instead);
  /** @type {Map<string, { mode: string, oid: string }>} */
  const entries = new Map();
  for (const record of listing.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, oid });
  }
  const dir = entries.get(MODEL_DIR);
  if (dir && dir.mode !== '040000') {
    const unusable = new Set([MODEL_DIR, ...Object.values(MODEL_FILES)]);
    const parsed = readModelTexts({}, { today, unusable });
    const line = formatDiagnostic('S2-MODEL', `${MODEL_DIR} is not a directory`, 'make .square2 a directory that holds the model files');
    return { present: true, model: finish(root, { ...parsed, diagnostics: [...parsed.diagnostics, line] }) };
  }
  if (!entries.has(MODEL_FILES.policy)) return { present: false, model: null };
  /** @type {ModelTexts} */
  const texts = {};
  /** @type {Set<string>} */
  const unusable = new Set();
  /** @type {string[]} */
  const extra = [];
  for (const key of /** @type {ModelFileKey[]} */ (Object.keys(MODEL_FILES))) {
    const file = MODEL_FILES[key];
    const entry = entries.get(file);
    if (!entry) continue;
    if (entry.mode !== '100644' && entry.mode !== '100755') {
      unusable.add(file);
      extra.push(formatDiagnostic('S2-MODEL', `${file} is not a regular file`, INSTEAD.file));
      continue;
    }
    const blob = await gitOrNull(['cat-file', 'blob', entry.oid]);
    if (blob === null || blob.code !== 0) throw new ToolError('S2-HISTORY', `revision ${JSON.stringify(rev)} cannot be read (${file})`, instead);
    texts[key] = blob.stdout;
  }
  const parsed = readModelTexts(texts, { today, unusable });
  return { present: true, model: finish(root, { ...parsed, diagnostics: [...parsed.diagnostics, ...extra] }) };
}
