import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compareStrings } from '../base/canonical-json.mjs';
import { ClockError, isIsoDate, today as clockToday } from '../base/clock.mjs';
import { ToolError, formatDiagnostic, formatFinding } from '../base/diagnostics.mjs';
import { GitError, isShallow, parentsOf, runGit, snapshotDiff, statusSnapshot, topLevel } from '../base/git.mjs';
import {
  MAX_SINCE_DAYS, WORKTREE_LABEL, checkoutDetached, replacePath, commitsSince, mirrorNodeModules, resolveCommit, stageForce, withTemporaryWorktree,
} from '../base/git/worktree.mjs';
import { isOsError } from '../base/process.mjs';
import { globProblem } from '../base/glob.mjs';
import { validate } from '../base/schema.mjs';
import { looksSecret } from '../base/secrets.mjs';
import { SYNC_ID } from '../checks/builtin/sync.mjs';
import { UNIT_IDS } from '../checks/builtin/units.mjs';
import { runCheck } from '../kernel/run.mjs';
import { parseJson } from '../model/evidence.mjs';
import { guardrailProblems, runs } from '../model/guardrails.mjs';
import { FIXTURES_DIR, MODEL_DIR, MODEL_FILES, SCHEMA_URL, formatModelFile, loadModel, loadModelAt } from '../model/load.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../base/process.mjs').Run} Run */

/**
 * @typedef {object} ReplayOptions
 * @property {string} root the top level of the repository
 * @property {string} [guardrail] the id of a guardrail of the model of the repository
 * @property {string} [candidate] a file outside the model that holds one guardrail record
 * @property {string | null} [fixtures] with `candidate`, required: a directory with the trees `bad` and `good`
 * @property {string} [commit] the commit to replay
 * @property {number} [since] days (1 to 3650): every first-parent commit of HEAD from that many days before `today` to its end
 * @property {Run} [run] the process runner of the pipeline
 * @property {string} [today] YYYY-MM-DD; default: the clock
 * @property {(line: string) => void} [notice]
 * @property {(name: string, pkg: string) => string[]} [resolveBin] for tests: how an engine finds a Node tool
 */

/**
 * @typedef {object} ReplayReport
 * @property {2} schema_version
 * @property {string} guardrail
 * @property {{ sha: string, fires: boolean }} commit
 * @property {{ sha: string | null, fires: boolean }} parent
 */

/**
 * @typedef {object} ReplayResult
 * @property {ReplayReport} report
 * @property {string} text the report in canonical form
 * @property {boolean} newly whether the guardrail fires on the commit and not on its first parent
 * @property {string[]} findings the finding lines of the guardrail on the commit
 */

/** @typedef {{ path: string, data: Buffer }} FixtureFile path: `bad/...` or `good/...` */

/** The decision anchor that the replayed record gets inside the temporary worktree. */
export const REPLAY_ANCHOR = '.square2/replay-anchor.md';
/** The largest candidate file that is read, in bytes. */
export const MAX_CANDIDATE_BYTES = 262_144;
/** The largest fixture file of a candidate, in bytes. */
export const MAX_FIXTURE_BYTES = 262_144;
/** The most bytes that the fixtures of a candidate hold together. */
export const MAX_FIXTURES_BYTES = 1_048_576;
/** What every line shows instead of the path of the checkout. */
export const ROOT_LABEL = '<root>';
/** The most commits that one `since` window may hold. */
export const MAX_SINCE_COMMITS = 500;
const ANCHOR_ID = 'replay';
const USAGE = 'S2-USAGE';
const USAGE_INSTEAD = 'run replay with (--guardrail <id> | --candidate <file> --fixtures <dir>) and (--commit <sha> | --since <days>)';
const RECORD_INSTEAD = 'write one guardrail record as JSON that matches schemas/model.v2.json (#/$defs/guardrail)';
const FIXTURES_INSTEAD = 'give a directory whose tree bad holds at least one regular file, with no link and no secret';
const GIT_INSTEAD = 'make sure git works in this repository and run again';
const PACKAGE_ENGINES = Object.freeze(['command', 'depcruise', 'eslint']);
const POLICY_FIELDS = Object.freeze(['branch', 'approvers', 'max_exception_ttl_days', 'generated', 'commands', 'engines']);

/** The replay could not judge the guardrail on a commit. */
export class ReplayError extends ToolError {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string} instead
   * @param {string[]} lines the lines of the pipeline
   */
  constructor(code, message, instead, lines) {
    super(code, message, instead);
    this.name = 'ReplayError';
    this.lines = lines;
  }
}

/** @type {Record<string, unknown> | null} */
let modelSchema = null;

/** @returns {Record<string, unknown>} */
function schema() {
  modelSchema ??= /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(SCHEMA_URL, 'utf8')));
  return modelSchema;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string[]} every text inside the value, keys included
 */
export function recordTexts(value) {
  /** @type {string[]} */
  const out = [];
  /** @type {unknown[]} */
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) stack.push(...v);
    else if (v !== null && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) {
        out.push(k);
        stack.push(item);
      }
    }
  }
  return out;
}

/**
 * Why the value is no guardrail record: a text with U+0000, the schema of a guardrail and the
 * record rules of the model, for the record as it is.
 * @param {unknown} value
 * @returns {string[]}
 */
export function recordProblems(value) {
  if (!isObject(value)) return ['the guardrail record is no JSON object'];
  if (recordTexts(value).some((t) => t.includes('\u0000'))) return ['the guardrail record holds the character U+0000'];
  const errors = validate(value, { $ref: '#/$defs/guardrail' }, schema());
  if (errors.length > 0) return errors.map((e) => `the guardrail record at ${e.pointer || '/'} ${e.message}`);
  return guardrailProblems(/** @type {Guardrail} */ (value));
}

/**
 * @template T
 * @param {() => Promise<T>} work
 * @param {string} what
 * @returns {Promise<T>}
 */
async function gitStep(work, what) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof GitError) throw new ToolError('S2-TOOL', `git failed while ${what}: ${err.message.split('\n')[0]}`, GIT_INSTEAD);
    throw err;
  }
}

/**
 * @param {string} path
 * @param {string} name how a message names the path
 * @returns {import('node:fs').Stats | null}
 */
function lstatOrNull(path, name) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (!isOsError(err)) throw err;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw new ToolError('S2-TOOL', `cannot look at ${name} (${err.code})`, 'make the files readable and run again');
  }
}

/**
 * The JSON value of a candidate file: a regular file (no link) of at most MAX_CANDIDATE_BYTES.
 * @param {string} file
 * @returns {unknown}
 */
export function readCandidateJson(file) {
  const abs = resolve(file);
  const st = lstatOrNull(abs, 'the candidate file');
  if (st === null || !st.isFile()) throw new ToolError(USAGE, 'the candidate file is no regular file', 'name a regular file (no link) as the candidate file');
  if (st.size > MAX_CANDIDATE_BYTES) throw new ToolError(USAGE, `the candidate file holds ${st.size} bytes, more than ${MAX_CANDIDATE_BYTES}`, 'keep the candidate file to one guardrail record');
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `the candidate file cannot be read (${err.code})`, 'make the candidate file readable');
  }
  if (text.length > MAX_CANDIDATE_BYTES) throw new ToolError(USAGE, `the candidate file holds more than ${MAX_CANDIDATE_BYTES} bytes`, 'keep the candidate file to one guardrail record');
  const parsed = parseJson(text);
  if (parsed.error) throw new ToolError(USAGE, `the candidate file is no JSON: ${parsed.error.message}`, RECORD_INSTEAD);
  return parsed.doc;
}

/**
 * The guardrail record of a candidate file: one JSON object that is a guardrail record.
 * @param {string} file
 * @returns {Guardrail}
 */
export function readCandidateFile(file) {
  const value = readCandidateJson(file);
  const problems = recordProblems(value);
  if (problems.length > 0) throw new ToolError(USAGE, `the candidate file holds no valid guardrail record: ${problems[0]}`, RECORD_INSTEAD);
  return /** @type {Guardrail} */ (value);
}

/**
 * Read the trees `bad` and `good` below `dir`. With `strict` (a candidate): `dir` is a directory
 * and no link, every entry is a directory or a regular file (a link is refused, so no path leaves
 * the directory), `bad` holds at least one regular file, no file is larger than
 * MAX_FIXTURE_BYTES and all together are not larger than MAX_FIXTURES_BYTES (both judged from the
 * size before a file is read), and no path or text looks like a secret. Without it (the fixtures
 * of the work tree): only regular files are read. A file that cannot be read is `[S2-TOOL]`
 * naming `label` and the path.
 * @param {string} dir
 * @param {{ strict: boolean, label: string }} opts
 * @returns {{ files: FixtureFile[], problems: string[] }}
 */
export function readFixtures(dir, { strict, label }) {
  /** @type {FixtureFile[]} */
  const files = [];
  /** @type {string[]} */
  const problems = [];
  let total = 0;
  let tooMuch = false;
  const top = lstatOrNull(dir, label);
  if (top === null || !top.isDirectory()) return { files, problems: strict ? [`${label} is no directory`] : [] };
  /**
   * @param {string} abs
   * @param {string} rel
   */
  const walk = (abs, rel) => {
    let names;
    try {
      names = readdirSync(abs).sort(compareStrings);
    } catch (err) {
      if (!isOsError(err)) throw err;
      throw new ToolError('S2-TOOL', `cannot read ${label}/${rel} (${err.code})`, 'make the fixtures readable');
    }
    for (const name of names) {
      const childAbs = join(abs, name);
      const childRel = `${rel}/${name}`;
      const st = lstatOrNull(childAbs, `${label}/${childRel}`);
      if (st === null) continue;
      if (st.isDirectory()) walk(childAbs, childRel);
      else if (st.isFile()) {
        if (strict) {
          if (st.size > MAX_FIXTURE_BYTES) {
            problems.push(`${label}/${childRel} holds ${st.size} bytes, more than ${MAX_FIXTURE_BYTES}`);
            continue;
          }
          total += st.size;
          if (total > MAX_FIXTURES_BYTES) {
            if (!tooMuch) problems.push(`${label} hold more than ${MAX_FIXTURES_BYTES} bytes together`);
            tooMuch = true;
            continue;
          }
        }
        let data;
        try {
          data = readFileSync(childAbs);
        } catch (err) {
          if (!isOsError(err)) throw err;
          throw new ToolError('S2-TOOL', `cannot read ${label}/${childRel} (${err.code})`, 'make the fixture files readable');
        }
        if (strict && (looksSecret(childRel) || looksSecret(data.toString('utf8')))) problems.push(`${label}/${childRel} looks like it holds a secret`);
        files.push({ path: childRel, data });
      } else if (strict) problems.push(`${label}/${childRel} is ${st.isSymbolicLink() ? 'a link' : 'no regular file'}`);
    }
  };
  for (const side of ['bad', 'good']) {
    const st = lstatOrNull(join(dir, side), `${label}/${side}`);
    if (st === null) continue;
    if (!st.isDirectory()) {
      if (strict) problems.push(`${label}/${side} is ${st.isSymbolicLink() ? 'a link' : 'no directory'}`);
      continue;
    }
    walk(join(dir, side), side);
  }
  if (strict && !files.some((f) => f.path.startsWith('bad/'))) problems.push(`${label}/bad holds no regular file`);
  if (strict && !files.some((f) => f.path.startsWith('good/'))) problems.push(`${label}/good holds no regular file`);
  return { files, problems };
}

/**
 * @param {Guardrail} record
 * @returns {Guardrail} the record in enforce with the decision anchor of the replay
 */
function enforced(record) {
  return /** @type {Guardrail} */ ({ ...structuredClone(record), state: 'enforce', proof: { kind: 'decision', anchor: `${REPLAY_ANCHOR}#${ANCHOR_ID}` } });
}

/**
 * @param {Guardrail} record
 * @returns {Guardrail} the record as it runs in the temporary worktree
 */
function replayed(record) {
  const out = enforced(record);
  const problems = guardrailProblems(out);
  if (problems.length > 0) throw new ToolError(USAGE, `${problems[0]}, so it cannot run`, RECORD_INSTEAD);
  return out;
}

/**
 * @param {Pick<Guardrail, 'id' | 'kind' | 'check'>} record
 * @returns {boolean} whether the check of the record loads the installed packages of the checkout:
 * the engines eslint, depcruise and command, and the built-in unit checks (they start tsc or the
 * package manager)
 */
export function needsPackages(record) {
  if (record.kind === 'builtin') return UNIT_IDS.includes(record.id);
  const check = /** @type {Record<string, unknown> | undefined} */ (record.check);
  return record.kind === 'engine' && typeof check?.engine === 'string' && PACKAGE_ENGINES.includes(check.engine);
}

const MINIMAL_POLICY = Object.freeze({
  schema_version: 2,
  branch: 'main',
  approvers: ['replay'],
  protected: [REPLAY_ANCHOR],
  max_exception_ttl_days: 90,
  vendored_path: null,
});

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {boolean} whether the field holds a value that is valid by the policy schema and, for
 * globs, by the glob rules
 */
function validField(key, value) {
  if (value === undefined || validate({ ...MINIMAL_POLICY, [key]: value }, { $ref: '#/$defs/policy' }, schema()).length > 0) return false;
  if (key === 'generated') return /** @type {string[]} */ (value).every((g) => globProblem(g) === null);
  return true;
}

/**
 * The settings of the current policy that every replay uses: its engine settings, and the fields
 * that a made policy takes over, each only where it is valid in the current policy.
 * @param {Record<string, any>} current the policy of the work tree (may be partial or invalid)
 * @returns {{ engines: Record<string, any> | null, made: Record<string, any> }}
 */
export function replayPolicy(current) {
  /** @type {Record<string, any>} */
  const made = { ...MINIMAL_POLICY, protected: [...MINIMAL_POLICY.protected], approvers: [...MINIMAL_POLICY.approvers], anchors: [] };
  for (const key of POLICY_FIELDS) if (validField(key, current[key])) made[key] = structuredClone(current[key]);
  const engines = validField('engines', current.engines) ? structuredClone(current.engines) : null;
  return { engines, made };
}

/**
 * Give every engine command whose first argument is a relative path to a regular file inside the
 * checkout that file's absolute path, so the replay runs the same tool as a direct check.
 * @param {Record<string, any> | null | undefined} engines changed in place
 * @param {string} root the real path of the checkout
 */
function absoluteCommands(engines, root) {
  if (!isObject(engines)) return;
  for (const settings of Object.values(engines)) {
    const command = isObject(settings) ? settings.command : undefined;
    const first = Array.isArray(command) ? command[0] : undefined;
    if (typeof first !== 'string' || !/[\\/]/.test(first) || isAbsolute(first)) continue;
    if (first.split(/[\\/]/).includes('..') || !below(root, join(root, first))) continue;
    let real;
    try {
      real = realpathSync(join(root, first));
    } catch (err) {
      if (!isOsError(err)) throw err;
      continue;
    }
    if (!below(root, real)) continue;
    const st = lstatOrNull(real, first);
    if (st === null || !st.isFile()) continue;
    command[0] = real;
  }
}

/**
 * @param {string} root
 * @param {string} path
 * @returns {boolean} whether the path lies below the root, compared as text
 */
function below(root, path) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * @typedef {object} Overlay
 * @property {Guardrail} record the record of the work tree or the candidate, as it runs
 * @property {FixtureFile[]} fixtures the fixtures of the record
 * @property {{ engines: Record<string, any> | null, made: Record<string, any> }} policy
 * @property {boolean} preFormat whether the commit has neither `.square2/policy.json` nor `.square2/guardrails.json`
 */

/**
 * @param {string} sha
 * @returns {never}
 */
function syncNotRun(sha) {
  const message = `the model of commit ${sha.slice(0, 12)} does not run ${SYNC_ID}, so its enforcement block cannot be judged`;
  const instead = `replay ${SYNC_ID} only on commits whose model runs it, and whose parent's model runs it`;
  throw new ReplayError(USAGE, message, instead, [formatDiagnostic(USAGE, message, instead)]);
}

/**
 * Put the replayed record into the model of the worktree of commit `sha`. A commit from before
 * this model format (`preFormat`) gets only what the replay writes (a made policy, the one record,
 * the anchor, the fixtures), and every other fixed model file of it is removed; a commit that has
 * `.square2/guardrails.json` without a policy gets nothing, so that the load names the missing
 * policy. A commit with a policy keeps
 * its model, with the engine settings of the current policy and the decision anchor added; when
 * something of it is wrong (`.square2` or `.square2/fixtures` no real directory, a model file no
 * regular file, a policy or guardrail file that is no valid JSON of its schema), nothing is
 * written, so that the load names it. A built-in guardrail that the commit's model runs keeps the
 * record of the commit as it is; one that it holds but does not run is raised to enforce; one it
 * lacks gets the given record. `ARCH-SYNC` that the commit's model does not run is a ReplayError.
 * Any other guardrail: the given record replaces any record with its id in both guardrail files.
 * The fixtures of the record replace the commit's. Everything written is staged in the worktree's
 * own index.
 * @param {string} tree
 * @param {Overlay} o
 * @param {string} sha
 */
async function overlay(tree, o, sha) {
  const id = o.record.id;
  const builtin = o.record.kind === 'builtin';
  for (const dir of [MODEL_DIR, FIXTURES_DIR]) {
    const st = lstatOrNull(join(tree, dir), dir);
    if (st !== null && !st.isDirectory()) return;
  }
  const policySt = lstatOrNull(join(tree, MODEL_FILES.policy), MODEL_FILES.policy);
  /** @type {Array<[string, string]>} */
  const writes = [];
  /** @type {string[]} */
  const removes = [];
  if (policySt === null) {
    if (!o.preFormat) return;
    if (id === SYNC_ID) syncNotRun(sha);
    for (const [key, file] of Object.entries(MODEL_FILES)) if (key !== 'policy' && lstatOrNull(join(tree, file), file) !== null) removes.push(file);
    writes.push([MODEL_FILES.policy, formatModelFile({ ...o.policy.made, anchors: [REPLAY_ANCHOR] })]);
    writes.push([MODEL_FILES.guardrails, formatModelFile({ schema_version: 2, guardrails: [o.record] })]);
  } else {
    if (!policySt.isFile()) return;
    for (const file of Object.values(MODEL_FILES)) {
      const st = lstatOrNull(join(tree, file), file);
      if (st !== null && !st.isFile()) return;
    }
    const own = readModelFile(tree, MODEL_FILES.policy);
    if (!own || validate(own, { $ref: '#/$defs/policy' }, schema()).length > 0) return;
    /** @type {Record<string, Record<string, any> | null>} */
    const docs = {};
    for (const key of /** @type {const} */ (['guardrails', 'generated'])) {
      const doc = readModelFile(tree, MODEL_FILES[key]);
      if (doc === undefined || (doc !== null && validate(doc, { $ref: '#/$defs/guardrails' }, schema()).length > 0)) return;
      docs[key] = doc;
    }
    const anchors = Array.isArray(own.anchors) ? own.anchors : [];
    /** @type {Record<string, any>} */
    const next = { ...own, anchors: anchors.includes(REPLAY_ANCHOR) ? anchors : [...anchors, REPLAY_ANCHOR] };
    if (o.policy.engines === null) delete next.engines;
    else next.engines = o.policy.engines;
    writes.push([MODEL_FILES.policy, formatModelFile(next)]);
    const lists = /** @type {Array<['guardrails' | 'generated', Guardrail[]]>} */ ((/** @type {const} */ (['guardrails', 'generated'])).map((key) => [key, /** @type {Guardrail[]} */ (docs[key]?.guardrails ?? [])]));
    const held = lists.flatMap(([, list]) => list).find((g) => g.id === id);
    /** @type {(g: Guardrail) => Guardrail | null} */
    let change;
    let add = false;
    if (builtin && held !== undefined && held.kind === 'builtin') {
      if (!runs(held) && id === SYNC_ID) syncNotRun(sha);
      change = (g) => (runs(g) ? g : enforced(g));
    } else {
      if (builtin && id === SYNC_ID) syncNotRun(sha);
      change = () => null;
      add = true;
    }
    for (const [key, list] of lists) {
      const doc = docs[key];
      if (!list.some((g) => g.id === id) && !(add && key === 'guardrails')) continue;
      /** @type {Guardrail[]} */
      const out = [];
      for (const g of list) {
        if (g.id !== id) out.push(g);
        else {
          const kept = change(g);
          if (kept !== null) out.push(kept);
        }
      }
      if (add && key === 'guardrails') out.push(o.record);
      writes.push([MODEL_FILES[key], formatModelFile({ ...(doc ?? { schema_version: 2 }), guardrails: out })]);
    }
  }
  const target = `${FIXTURES_DIR}/${id}`;
  /** @type {string[]} */
  const staged = [REPLAY_ANCHOR];
  let at = MODEL_DIR;
  try {
    for (const file of removes) {
      at = file;
      rmSync(join(tree, file), { recursive: true, force: true });
    }
    at = REPLAY_ANCHOR;
    writeIn(tree, REPLAY_ANCHOR, `<a id="${ANCHOR_ID}"></a>\n`);
    for (const [file, text] of writes) {
      at = file;
      writeIn(tree, file, text);
      staged.push(file);
    }
    at = target;
    realDir(tree, FIXTURES_DIR);
    rmSync(join(tree, target), { recursive: true, force: true });
    for (const f of o.fixtures) {
      at = `${target}/${f.path}`;
      const abs = join(tree, target, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.data);
    }
    if (o.fixtures.length > 0) staged.push(target);
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot write ${at} in the replay worktree (${err.code})`, 'make the temporary directory writable and run again');
  }
  await gitStep(() => stageForce(tree, staged), 'staging the replayed record in the temporary worktree');
}

/**
 * Make every directory of `rel` below `tree` a real directory: a link or a file in the way is
 * removed, never followed.
 * @param {string} tree
 * @param {string} rel
 * @returns {string} the absolute directory
 */
function realDir(tree, rel) {
  let at = tree;
  for (const part of rel.split('/').filter((p) => p !== '')) {
    at = join(at, part);
    const st = lstatOrNull(at, rel);
    if (st !== null && st.isDirectory()) continue;
    if (st !== null) rmSync(at, { force: true });
    mkdirSync(at);
  }
  return at;
}

/**
 * Write a file of the temporary worktree without following a link on its path.
 * @param {string} tree
 * @param {string} rel
 * @param {string} text
 */
function writeIn(tree, rel, text) {
  const slash = rel.lastIndexOf('/');
  const dir = realDir(tree, slash < 0 ? '' : rel.slice(0, slash));
  const abs = join(dir, rel.slice(slash + 1));
  const st = lstatOrNull(abs, rel);
  if (st !== null) rmSync(abs, { recursive: !st.isFile(), force: true });
  writeFileSync(abs, text);
}

/**
 * @param {string} tree
 * @param {string} rel
 * @returns {Record<string, any> | null | undefined} the JSON object of a regular file, null when the
 * file is absent or no regular file, undefined when it cannot be read as a JSON object
 */
function readModelFile(tree, rel) {
  const st = lstatOrNull(join(tree, rel), rel);
  if (st === null || !st.isFile()) return null;
  const parsed = parseJson(readFileSync(join(tree, rel), 'utf8'));
  return parsed.error || !isObject(parsed.doc) ? undefined : parsed.doc;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function checkedToday(value) {
  if (value === undefined) {
    try {
      return clockToday();
    } catch (err) {
      if (err instanceof ClockError) throw new ToolError(USAGE, err.message, 'set SQUARE2_TODAY to a date YYYY-MM-DD or leave it unset');
      throw err;
    }
  }
  if (!isIsoDate(value)) throw new ToolError(USAGE, `today ${JSON.stringify(value)} is no date YYYY-MM-DD`, 'give the date as YYYY-MM-DD');
  return /** @type {string} */ (value);
}

/**
 * @param {ReplayOptions} options
 */
function checkedOptions(options) {
  const hasGuardrail = options.guardrail !== undefined;
  const hasCandidate = options.candidate !== undefined;
  if (hasGuardrail === hasCandidate) throw new ToolError(USAGE, 'replay needs exactly one of a guardrail id and a candidate file', USAGE_INSTEAD);
  if (hasGuardrail && typeof options.guardrail !== 'string') throw new ToolError(USAGE, 'the guardrail id is no text', USAGE_INSTEAD);
  if (hasCandidate && typeof options.candidate !== 'string') throw new ToolError(USAGE, 'the candidate file is no text', USAGE_INSTEAD);
  if (options.fixtures === '') throw new ToolError(USAGE, 'the fixtures are an empty text', 'give the directory with the trees bad and good of the candidate');
  const hasFixtures = options.fixtures !== undefined && options.fixtures !== null;
  if (hasFixtures && (!hasCandidate || typeof options.fixtures !== 'string')) throw new ToolError(USAGE, 'fixtures go with a candidate file only', USAGE_INSTEAD);
  if (hasCandidate && !hasFixtures) {
    const message = 'a candidate needs its fixtures, so it cannot be judged without them';
    throw new ReplayError(USAGE, message, USAGE_INSTEAD, [formatDiagnostic(USAGE, message, USAGE_INSTEAD)]);
  }
  const hasCommit = options.commit !== undefined;
  const hasSince = options.since !== undefined;
  if (hasCommit === hasSince) throw new ToolError(USAGE, 'replay needs exactly one of a commit and a number of days', USAGE_INSTEAD);
  if (hasCommit && (typeof options.commit !== 'string' || options.commit === '')) throw new ToolError(USAGE, 'the commit is no text', USAGE_INSTEAD);
  if (hasSince && !(typeof options.since === 'number' && Number.isSafeInteger(options.since) && options.since >= 1 && options.since <= MAX_SINCE_DAYS)) {
    throw new ToolError(USAGE, `the number of days ${String(options.since)} is no whole number from 1 to ${MAX_SINCE_DAYS}`, `give --since a whole number of days from 1 to ${MAX_SINCE_DAYS}`);
  }
}

/**
 * @param {string} text
 * @param {ReadonlyArray<[string, string]>} pairs a path and what shows instead, longest path first
 * @returns {string}
 */
function shown(text, pairs) {
  let out = text;
  for (const [path, label] of pairs) out = replacePath(out, path, label);
  return out;
}

/**
 * @param {string} what
 * @param {readonly string[]} diagnostics
 * @param {ReadonlyArray<[string, string]>} pairs
 * @returns {ReplayError} `[S2-MODEL]` with the diagnostics as its lines
 */
function modelError(what, diagnostics, pairs) {
  const lines = diagnostics.map((l) => shown(l, pairs));
  return new ReplayError('S2-MODEL', `${what} is not valid: ${lines[0] ?? ''}`, 'fix the model and replay again', lines);
}

/**
 * The ToolError with the paths replaced in its message, its fix and its lines.
 * @param {ToolError} err
 * @param {ReadonlyArray<[string, string]>} pairs
 * @returns {ToolError}
 */
function withoutPaths(err, pairs) {
  err.message = shown(err.message, pairs);
  err.instead = shown(err.instead, pairs);
  const any = /** @type {any} */ (err);
  if (Array.isArray(any.lines)) any.lines = any.lines.map((/** @type {unknown} */ l) => (typeof l === 'string' ? shown(l, pairs) : l));
  return err;
}

/**
 * Run ONE guardrail on a commit and on its first parent, each in a temporary worktree outside the
 * repository, through the pipeline of the kernel, and give the replay report of each commit. With
 * `guardrail`, the record and its fixtures come from the work tree of the repository; with
 * `candidate`, from the file and from `fixtures`. In the worktree the record runs in the model of
 * that commit (see overlay), with a decision anchor of its own and the engine settings of the
 * current policy (an engine command that is a relative path to a file of the checkout runs that
 * file). The installed packages of the checkout are linked into the worktree only when the check
 * needs them (see needsPackages). A shallow clone is `[S2-HISTORY]`. The work tree and the index of
 * the repository do not change; every temporary worktree is removed. A commit that the pipeline
 * could not judge is a ReplayError with the diagnostics of the pipeline. No error, line or report
 * holds the path of the checkout (`<root>`) or of the worktree.
 * @param {ReplayOptions} given an equal notice line goes to its `notice` once
 * @returns {Promise<{ guardrail: string, results: ReplayResult[] }>}
 */
export async function replay(given) {
  checkedOptions(given);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {ReplayOptions} */
  const options = { ...given, notice: (line) => {
    if (seen.has(line)) return;
    seen.add(line);
    given.notice?.(line);
  } };
  const today = checkedToday(options.today);
  const top = await topLevel(options.root);
  if (top === null) throw new ToolError(USAGE, 'replay runs inside a git work tree', 'run it at the top level of the repository');
  const root = top;
  /** @type {Array<[string, string]>} */
  const pairs = [[root, ROOT_LABEL]];
  const real = realpathSync(root);
  if (real !== root) pairs.push([real, ROOT_LABEL]);
  try {
    return await replayIn(root, real, options, today, pairs);
  } catch (err) {
    if (err instanceof ToolError) throw withoutPaths(err, pairs);
    throw err;
  }
}

/**
 * @param {string} root
 * @param {string} real the real path of the root
 * @param {ReplayOptions} options
 * @param {string} today
 * @param {Array<[string, string]>} pairs the paths that lines do not show; the worktree is added
 * @returns {Promise<{ guardrail: string, results: ReplayResult[] }>}
 */
async function replayIn(root, real, options, today, pairs) {
  if (await gitStep(() => isShallow(root), 'looking at the history')) {
    throw new ToolError('S2-HISTORY', 'the repository is a shallow clone, so the first parent of a commit cannot be known', 'fetch the full history (git fetch --unshallow) and run again');
  }
  const model = await loadModel(root, { today, notice: (line) => options.notice?.(shown(line, pairs)) });
  if (model.diagnostics.length > 0) throw modelError('the model of the work tree', model.diagnostics, pairs);

  /** @type {Guardrail} */
  let record;
  /** @type {FixtureFile[]} */
  let fixtures;
  if (options.candidate !== undefined) {
    record = replayed(readCandidateFile(options.candidate));
    const read = readFixtures(resolve(/** @type {string} */ (options.fixtures)), { strict: true, label: 'the fixtures' });
    if (read.problems.length > 0) throw new ToolError(USAGE, read.problems[0] ?? 'the fixtures are not valid', FIXTURES_INSTEAD);
    fixtures = read.files;
  } else {
    const id = /** @type {string} */ (options.guardrail);
    const found = model.guardrails.find((g) => g.id === id);
    if (!found) throw new ToolError(USAGE, `the model has no guardrail ${JSON.stringify(id)}`, 'name a guardrail of .square2/guardrails.json or .square2/guardrails.generated.json');
    record = replayed(found);
    fixtures = readFixtures(join(root, FIXTURES_DIR, id), { strict: false, label: `${FIXTURES_DIR}/${id}` }).files;
  }
  const id = record.id;
  const policy = replayPolicy(isObject(model.policy) ? model.policy : {});
  absoluteCommands(policy.engines, real);
  absoluteCommands(policy.made.engines, real);

  /** @type {string[]} */
  let commits;
  if (options.commit !== undefined) {
    const sha = await gitStep(() => resolveCommit(root, /** @type {string} */ (options.commit)), 'resolving the commit');
    if (sha === null) throw new ToolError('S2-HISTORY', `${JSON.stringify(options.commit)} does not name a commit`, 'name a commit of this repository');
    commits = [sha];
  } else {
    const end = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
    const start = new Date(end - (/** @type {number} */ (options.since) + 1) * 86_400_000);
    commits = await gitStep(() => commitsSince(root, start, new Date(end - 1000)), 'listing the commits');
    if (commits.length > MAX_SINCE_COMMITS) {
      throw new ToolError(USAGE, `the last ${options.since} days hold ${commits.length} first-parent commits, more than ${MAX_SINCE_COMMITS}`, 'give --since fewer days, or replay single commits with --commit');
    }
  }
  /** @type {Map<string, string | null>} */
  const parentOf = new Map();
  for (const sha of commits) parentOf.set(sha, (await gitStep(() => parentsOf(root, sha), 'reading the parents'))[0] ?? null);

  const before = await gitStep(() => statusSnapshot(root), 'taking the status of the tree');
  /** @type {ReplayResult[]} */
  const results = [];
  const first = commits[0];
  /** @param {string} line */
  const outerNotice = (line) => options.notice?.(shown(line, pairs));
  if (first !== undefined) {
    const start = parentOf.get(first) ?? first;
    await gitStep(() => withTemporaryWorktree(root, start, async (tree) => {
      pairs.unshift([tree, WORKTREE_LABEL], [dirname(tree), WORKTREE_LABEL]);
      return judgeAll(tree);
    }, { mirror: needsPackages(record), notice: outerNotice }), 'replaying in a temporary worktree');
  }
  /**
   * @param {string} tree
   */
  async function judgeAll(tree) {
    /** @param {string} line */
    const notice = (line) => options.notice?.(shown(line, pairs));
    /** @type {Map<string, { fires: boolean, findings: string[] }>} */
    const judged = new Map();
    /**
     * Load the model of the commit as data: a model with diagnostics ends the replay with them.
     * @param {string} sha
     * @returns {Promise<boolean>} whether the commit is from before this model format
     */
    const commitModel = async (sha) => {
      const at = await loadModelAt(root, sha, { today });
      if (at.present) {
        if (at.model.diagnostics.length > 0) throw modelError(`the model of commit ${sha.slice(0, 12)}`, at.model.diagnostics, pairs);
        return false;
      }
      const guardrails = await gitStep(() => runGit(root, ['cat-file', '-e', `${sha}:${MODEL_FILES.guardrails}`]), 'reading the commit');
      return guardrails.code !== 0;
    };
    let fresh = true;
    const start = parentOf.get(/** @type {string} */ (first)) ?? first;
    /** @param {string} sha */
    const judge = async (sha) => {
      const known = judged.get(sha);
      if (known) return known;
      const preFormat = await commitModel(sha);
      if (!(fresh && sha === start)) {
        await checkoutDetached(tree, sha);
        if (needsPackages(record)) await mirrorNodeModules(real, tree);
      }
      fresh = false;
      await overlay(tree, { record, fixtures, policy, preFormat }, sha);
      const parents = await parentsOf(tree, sha);
      const result = await runCheck({ root: tree, only: [id], base: parents[0] ?? sha, today, run: options.run, notice, resolveBin: options.resolveBin, paths: pairs });
      const stats = /** @type {Record<string, { hits: number, unknown: boolean }> | undefined} */ (result.report.guardrails)?.[id];
      if (result.exitCode === 2 || stats === undefined || stats.unknown) {
        const diagnostics = /** @type {unknown[]} */ (Array.isArray(result.report.diagnostics) ? result.report.diagnostics : []).filter((l) => typeof l === 'string');
        const lines = /** @type {string[]} */ (diagnostics).map((l) => shown(l, pairs));
        const head = lines[0] ?? `[S2-TOOL] the pipeline did not judge ${id}`;
        const code = /^\[([A-Z0-9-]+)\]/.exec(head)?.[1] ?? 'S2-TOOL';
        throw new ReplayError(code, `the pipeline could not judge ${id} on ${sha.slice(0, 12)}: ${head}`, 'fix what the pipeline names and replay again', lines.length > 0 ? lines : [head]);
      }
      const findings = /** @type {Array<Record<string, any>>} */ (result.report.findings ?? [])
        .filter((f) => f.guardrail === id)
        .map((f) => formatFinding({ guardrail: f.guardrail, path: shown(String(f.path), pairs), line: f.line, message: shown(String(f.message), pairs), instead: shown(String(f.instead), pairs) }));
      const out = { fires: stats.hits > 0, findings };
      judged.set(sha, out);
      return out;
    };
    for (const sha of commits) {
      const parent = parentOf.get(sha) ?? null;
      const onParent = parent === null ? { fires: false, findings: [] } : await judge(parent);
      const onCommit = await judge(sha);
      /** @type {ReplayReport} */
      const report = { schema_version: 2, guardrail: id, commit: { sha, fires: onCommit.fires }, parent: { sha: parent, fires: onParent.fires } };
      results.push({ report, text: formatModelFile(report), newly: onCommit.fires && !onParent.fires, findings: onCommit.findings });
    }
  }
  const after = await gitStep(() => statusSnapshot(root), 'taking the status of the tree');
  const changed = snapshotDiff(before, after);
  if (changed.length > 0) {
    const paths = changed.filter((p) => p !== '\0status');
    const list = paths.length > 0 ? paths : ['(git status)'];
    throw new ToolError('S2-WROTE', `the replay changed the work tree or the index (${list.length} path(s): ${list.slice(0, 5).join(', ')})`, 'restore the named paths; replay must not write into the repository');
  }
  return { guardrail: id, results };
}
