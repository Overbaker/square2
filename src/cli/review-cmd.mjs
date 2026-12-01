import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { canonicalDocument, canonicalStringify } from '../base/canonical-json.mjs';
import { ToolError, escapeLine, formatDiagnostic } from '../base/diagnostics.mjs';
import { PathError, sha256Hex, toPosixPath } from '../base/fingerprint.mjs';
import { GitError, runGit } from '../base/git.mjs';
import { isOsError, onInterrupt } from '../base/process.mjs';
import { looksSecret } from '../base/secrets.mjs';
import { checkBudget, budgetConfig } from '../issues/budget.mjs';
import { GitHubError } from '../issues/github.mjs';
import { CANDIDATE_LABEL, LABEL, REVIEW_LABEL, TEST_LABEL, gateKey, parseKey, publish, reviewItems } from '../issues/publish.mjs';
import { StateIssue, advanceState } from '../issues/state.mjs';
import { withoutPaths } from '../judge/index.mjs';
import { CANDIDATE_STATE, evaluateCandidate, validateCandidate } from '../learn/candidate.mjs';
import { MAX_CANDIDATE_BYTES, MAX_FIXTURES_BYTES, MAX_FIXTURE_BYTES } from '../learn/replay.mjs';
import { STATES } from '../model/guardrails.mjs';
import { familyOf } from '../review/family.mjs';
import { inputId } from '../review/input-id.mjs';
import { DEFAULT_MAX_FINDINGS, MAX_QUESTIONS } from '../review/validate.mjs';
import { PrepareError, REVIEW_FILE, reviewConfig } from '../review/prepare.mjs';
import { MAX_BODY, estimateCost, parseTarget, renderCandidateComment, renderCandidateNote, renderStepSummary } from '../review/render.mjs';
import { resolutionActions } from '../review/resolution.mjs';
import { RunError, readAnalysis, runReview, writeAnalysis, writeWhole } from '../review/run.mjs';
import { CommandError, apiGitOps, github, modelOf, printResult, publishSettings, readJson, shownPath, stepSummary, text } from './publish-cmd.mjs';

/** @typedef {import('./publish-cmd.mjs').Io} Io */
/** @typedef {import('./publish-cmd.mjs').GitOps} GitOps */
/** @typedef {import('./publish-cmd.mjs').Invocation} Invocation */

/** The options of each subcommand of `review`. */
export const REVIEW_OPTIONS = /** @type {Readonly<Record<'prepare' | 'run' | 'validate' | 'publish' | 'guard-env', import('./publish-cmd.mjs').OptionTypes>>} */ (Object.freeze({
  prepare: { branch: { type: 'string' }, out: { type: 'string' }, pr: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, repo: { type: 'string' } },
  run: { context: { type: 'string' }, out: { type: 'string' }, model: { type: 'string' }, 'fallback-model': { type: 'string' }, 'allow-same-family': { type: 'boolean' } },
  validate: { context: { type: 'string' }, analysis: { type: 'string' }, out: { type: 'string' }, 'allow-same-family': { type: 'boolean' } },
  publish: { context: { type: 'string' }, analysis: { type: 'string' }, 'allow-same-family': { type: 'boolean' }, branch: { type: 'string' }, test: { type: 'boolean' }, nonce: { type: 'string' }, repo: { type: 'string' } },
  'guard-env': {},
}));

export const CREDENTIAL_VARS = Object.freeze(['GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN']);

/**
 * Env canary for the model step: the names of GitHub credentials present.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function credentialsInEnv(env) {
  return CREDENTIAL_VARS.filter((k) => env[k] !== undefined);
}

/**
 * @param {string} rel module path relative to this file
 * @param {() => Promise<any>} get the import of that module
 * @returns {Promise<any>}
 */
async function load(rel, get) {
  try {
    return await get();
  } catch (e) {
    throw new CommandError(formatDiagnostic('S2-REVIEW', `cannot load ${rel.replace(/^\.\.\//, 'src/')}: ${e instanceof Error ? e.message.split('\n')[0] : 'error'}`, 'install a complete square² (re-run `square2 vendor`)'));
  }
}

/** @type {Required<import('./publish-cmd.mjs').ReviewImpl>} */
const DEFAULT_REVIEW = {
  async prepare(opts) {
    const mod = await load('../review/prepare.mjs', () => import('../review/prepare.mjs'));
    return mod.prepare(opts);
  },
  async validate(opts) {
    const v = await load('../review/validate.mjs', () => import('../review/validate.mjs'));
    const cl = await load('../review/changed-lines.mjs', () => import('../review/changed-lines.mjs'));
    const context = /** @type {any} */ (opts.context);
    const commitLines = context?.commit_lines && typeof context.commit_lines === 'object'
      ? new Map(Object.entries(context.commit_lines).map(([sha, lines]) => [sha, cl.changedLinesFromJSON(/** @type {any} */ (lines))]))
      : undefined;
    return v.validateReview(opts.output, {
      groups: Array.isArray(context?.groups) ? context.groups : [],
      changedLines: cl.changedLinesFromJSON(context?.changed_lines ?? {}),
      commitLines,
      commits: Array.isArray(context?.call_commits) ? context.call_commits : undefined,
      maxFindings: typeof context?.caps?.max_findings === 'number' ? context.caps.max_findings : undefined,
    });
  },
};

/**
 * `--out` / `--context` name either a context directory or its context.json.
 * @param {string} p
 * @returns {{ dir: string, file: string }}
 */
export function contextPaths(p) {
  return p.endsWith('.json') ? { dir: dirname(p), file: p } : { dir: p, file: join(p, 'context.json') };
}

/**
 * Review issues with anchors: open ones (targets and the resolution pass)
 * and closed-as-completed mechanizable ones without a candidate yet.
 * @param {import('../issues/github.mjs').GitHub} gh
 */
export async function reviewTargets(gh) {
  /** @type {import('../review/resolution.mjs').OpenFinding[]} */
  const open = [];
  /** @type {import('../review/prompt.mjs').ConfirmedFinding[]} */
  const confirmed = [];
  /** @type {{ issue: number, reason: string }[]} mechanizable confirmed issues without a born_from: no candidate */
  const unborn = [];
  for (const issue of await gh.listIssues(LABEL)) {
    if (!issue.labels.includes(REVIEW_LABEL)) continue;
    const key = parseKey(issue.body);
    const t = parseTarget(issue.body);
    if (!key || !t) continue;
    const base = { number: issue.number, key, path: t.path, line: t.line, title: t.title, failure_case: t.failure_case, enclosing_symbol: t.enclosing_symbol };
    if (issue.state === 'open') open.push(base);
    else if (issue.state_reason === 'completed' && t.mechanizable === true && !issue.labels.includes(CANDIDATE_LABEL)) {
      if (typeof t.commit === 'string' && /^[0-9a-f]{7,64}$/.test(t.commit)) confirmed.push({ ...base, born_from: t.commit });
      else unborn.push({ issue: issue.number, reason: 'born_from unknown (blame failed)' });
    }
  }
  return { open: open.sort((a, b) => a.number - b.number), confirmed: confirmed.sort((a, b) => a.number - b.number), unborn: unborn.sort((a, b) => a.issue - b.issue) };
}

/**
 * Price table from `price: {input, cached, output, currency}` of review.json (per million tokens).
 * @param {Record<string, any> | null} review
 * @returns {{ input: number, cached: number, output: number, currency: string } | null}
 */
export function priceTable(review) {
  const p = review?.price;
  if (!p) return null;
  return { input: p.input, cached: p.cached, output: p.output, currency: typeof p.currency === 'string' ? p.currency : 'USD' };
}

/**
 * Family of a deployment: a configured reviewer with that model, else the name map.
 * @param {string} model
 * @param {{ family: string, model: string }[]} reviewers
 * @returns {string | null}
 */
export function modelFamily(model, reviewers) {
  return reviewers.find((r) => r.model === model)?.family ?? familyOf(model);
}

/**
 * The model a run may use: an override stays within the selected reviewer's
 * family unless `allowSameFamily` (an unknown family counts as a change).
 * @param {{ reviewer: { family: string, model: string }, reviewers?: { family: string, model: string }[] }} context
 * @param {string} model
 * @param {boolean} allowSameFamily
 * @returns {string | null} a refusal reason, or null
 */
export function modelProblem(context, model, allowSameFamily) {
  if (model === context.reviewer.model || allowSameFamily) return null;
  const fam = modelFamily(model, context.reviewers ?? [context.reviewer]);
  if (fam === context.reviewer.family) return null;
  return `model ${model} is ${fam ? `in family ${fam}` : 'of unknown family'}, not the selected reviewer family ${context.reviewer.family}`;
}

/**
 * @param {string} path
 * @param {unknown} doc
 */
function writeJson(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  writeWhole(path, canonicalDocument(doc));
}

/**
 * The publish step's view of a run, re-derived from the prepare context and
 * the analysis artifact only. Of the analysis it trusts nothing but the
 * result JSON (per call), the model that answered (per call) and the token
 * counts; same_family and the family check come from the context, the
 * configured reviewers and the publish step's own `--allow-same-family`.
 * Each published finding's commit is `git blame` of its line (this step has
 * the checkout); when blame fails the finding has no born_from.
 * @param {{ context: any, analysis: import('../review/run.mjs').Analysis, validate: (o: Record<string, unknown>) => Promise<any>, root: string, allowSameFamily?: boolean, reviewers?: { family: string, model: string }[] }} a
 */
async function rederive(a) {
  const { context, analysis } = a;
  for (const k of ['range', 'policy_digest', 'reviewer', 'groups', 'changed_lines']) {
    if (!context || typeof context !== 'object' || context[k] === undefined) throw new CommandError(formatDiagnostic('S2-PUBLISH', `review context lacks ${k}`, 'pass the context directory written by `square2 review prepare`'));
  }
  const reviewers = [...(a.reviewers ?? []), ...(Array.isArray(context.reviewers) ? context.reviewers : [context.reviewer])];
  const allow = a.allowSameFamily === true;
  const calls = Array.isArray(context.calls) ? context.calls : [];
  /** @type {any} */
  let res;
  /** @type {string} */
  let id;
  /** @type {string | null} */
  let model;
  if (calls.length === 0) {
    model = analysis.usage.model_used;
    if (model === null || analysis.result === null) return { ok: false, errors: ['the analysis produced no result'] };
    const refusal = modelProblem({ ...context, reviewers }, model, allow);
    if (refusal) return { ok: false, errors: [refusal] };
    const family = modelFamily(model, reviewers) ?? context.reviewer.family;
    id = inputId({ ...context.range, policy_digest: context.policy_digest, reviewer_family: family, model });
    res = await a.validate({ repoRoot: a.root, context, output: analysis.result });
    if (!res || res.ok !== true) return { ok: false, errors: Array.isArray(res?.errors) ? res.errors.map(String) : ['validation failed'] };
    for (const k of ['published', 'demoted', 'questions', 'suggestions']) if (!Array.isArray(res[k])) res[k] = [];
    res.notes = [];
  } else {
    const merged = await mergeCalls({ ...a, calls, reviewers, allowSameFamily: allow });
    if (!merged.ok) return merged;
    res = merged.res;
    id = merged.id;
    model = merged.model;
  }
  /** @type {{ call: string | null, model: string, family: string | null }[]} */
  const families = calls.length === 0
    ? [{ call: null, model: /** @type {string} */ (model), family: modelFamily(/** @type {string} */ (model), reviewers) }]
    : res.call_families;
  const authors = Array.isArray(context.author_families) ? context.author_families : [];
  // same family when ANY model that answered is outside the selected family or shares an author family
  const sameFamily = context.same_family === true || families.some((f) => f.family === null || f.family !== context.reviewer.family || authors.includes(f.family));
  const byNumber = new Map((Array.isArray(context.resolution_prompts) ? context.resolution_prompts : []).map((/** @type {any} */ rp) => [rp.issue.number, rp.issue]));
  const answers = analysis.resolutions.filter((r) => byNumber.has(r.issue)).map((r) => ({ issue: byNumber.get(r.issue), raw: r.answer }));
  const shas = Array.isArray(context.commits) ? context.commits.map((/** @type {any} */ c) => c.sha) : [];
  const resolutions = resolutionActions(answers, shas).filter((x) => x.action === 'close').map((x) => ({ key: x.issue.key, commit: /** @type {string} */ (x.sha), evidence: x.evidence }));
  /** @type {any[]} */
  const published = [];
  for (const f of res.published) {
    const rev = calls.length > 0 ? f.commit : context.range.to_sha;
    const born = f.side === 'LEFT' ? (calls.length > 0 ? f.commit ?? null : null) : await blameCommit(a.root, rev, f.path, f.line);
    published.push({ ...f, commit: born ?? f.commit ?? context.range.to_sha, born_from: born });
  }
  res.published = published;
  return {
    ok: true,
    review: { ...res, input_id: id, model, range: context.range, branch: context.branch, same_family: sameFamily, call_families: families, language: res.language, usage: analysis.usage.usage },
    resolutions,
  };
}

/**
 * The commit that last changed `path:line` at `rev` (`git blame --porcelain`), or null.
 * @param {string} root
 * @param {string | undefined} rev
 * @param {string} path
 * @param {number} line
 * @returns {Promise<string | null>}
 */
export async function blameCommit(root, rev, path, line) {
  if (typeof rev !== 'string' || !/^[0-9a-f]{7,64}$/.test(rev) || !Number.isSafeInteger(line) || line < 1) return null;
  try {
    const r = await runGit(root, ['blame', '--porcelain', '-L', `${line},${line}`, rev, '--', path]);
    const m = r.code === 0 ? /^([0-9a-f]{40,64}) /.exec(r.stdout) : null;
    return m && !/^0+$/.test(m[1]) ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Heavy range: validate each call's result against its own view (its group
 * shown, the others not; its own per-commit shown lines), then merge.
 * Findings off the shown lines of a file the call showed are demoted;
 * findings on a file the call did not show are unanchored notes for the
 * digest. Run caps: at most max_findings × 2 findings (most severe kept) and
 * MAX_QUESTIONS questions. The run's input_id is the hash of the sorted
 * per-call input_ids, each binding the range, policy digest, family, the
 * model that answered and the group.
 * @param {{ context: any, analysis: import('../review/run.mjs').Analysis, validate: (o: Record<string, unknown>) => Promise<any>, root: string, calls: any[], reviewers?: { family: string, model: string }[], allowSameFamily?: boolean }} a
 * @returns {Promise<{ ok: true, res: any, id: string, model: string } | { ok: false, errors: string[] }>}
 */
export async function mergeCalls(a) {
  const { context, analysis } = a;
  const reviewers = a.reviewers ?? (Array.isArray(context.reviewers) ? context.reviewers : [context.reviewer]);
  const answers = new Map(analysis.results.map((r) => [r.call, r.result]));
  const models = new Map((analysis.usage.calls ?? []).map((c) => [c.call, c.model_used]));
  const RANK = /** @type {Record<string, number>} */ ({ Blocker: 0, Major: 1, Minor: 2, Nit: 3 });
  /** @type {string[]} */
  const ids = [];
  /** @type {any[]} */
  const groups = [];
  /** @type {Map<string, any>} */
  const byKey = new Map();
  /** @type {any[]} */
  const demoted = [];
  /** @type {any[]} */
  const notes = [];
  /** @type {string[]} */
  const questions = [];
  /** @type {string[]} */
  const suggestions = [];
  let duplicates = 0;
  let language = null;
  /** @type {string | null} */
  let first = null;
  /** @type {{ call: string, model: string, family: string | null }[]} */
  const callFamilies = [];
  for (const call of a.calls) {
    const output = answers.get(call.id);
    const model = models.get(call.id);
    if (typeof output !== 'string' || typeof model !== 'string') return { ok: false, errors: [`call ${call.id} (group ${call.group}) produced no result`] };
    const refusal = modelProblem({ ...context, reviewers }, model, a.allowSameFamily === true);
    if (refusal) return { ok: false, errors: [`call ${call.id}: ${refusal}`] };
    first ??= model;
    callFamilies.push({ call: call.id, model, family: modelFamily(model, reviewers) });
    const family = modelFamily(model, reviewers) ?? context.reviewer.family;
    const base = inputId({ ...context.range, policy_digest: context.policy_digest, reviewer_family: family, model });
    ids.push(sha256Hex(canonicalStringify(['call', base, call.group])));
    const view = {
      ...context,
      groups: context.groups.map((/** @type {any} */ g) => ({ ...g, shown: g.id === call.group })),
      changed_lines: {},
      commit_lines: call.changed_lines ?? {},
      call_commits: Array.isArray(call.commits) ? call.commits : Object.keys(call.changed_lines ?? {}),
    };
    const r = await a.validate({ repoRoot: a.root, context: view, output });
    if (!r || r.ok !== true) return { ok: false, errors: (Array.isArray(r?.errors) ? r.errors.map(String) : ['validation failed']).map((/** @type {string} */ e) => `call ${call.id} (group ${call.group}): ${e}`) };
    language ??= r.language;
    groups.push(...(Array.isArray(r.groups) ? r.groups.filter((/** @type {any} */ g) => g && g.id === call.group) : []));
    duplicates += Number(r.duplicates ?? 0);
    questions.push(...(Array.isArray(r.questions) ? r.questions : []));
    suggestions.push(...(Array.isArray(r.suggestions) ? r.suggestions : []));
    const shown = new Set(Array.isArray(call.shown_files) ? call.shown_files : []);
    for (const f of Array.isArray(r.demoted) ? r.demoted : []) (shown.has(f.path) ? demoted : notes).push(f);
    for (const f of Array.isArray(r.published) ? r.published : []) {
      const prev = byKey.get(f.key);
      if (!prev) byKey.set(f.key, f);
      else {
        duplicates++;
        if (RANK[f.severity] < RANK[prev.severity]) byKey.set(f.key, f);
      }
    }
  }
  const max = (typeof context?.caps?.max_findings === 'number' ? context.caps.max_findings : DEFAULT_MAX_FINDINGS) * 2;
  const ranked = [...byKey.values()].sort((x, y) => RANK[x.severity] - RANK[y.severity] || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const id = sha256Hex(canonicalStringify(['calls', ...[...ids].sort()]));
  return {
    ok: true,
    id,
    model: /** @type {string} */ (first),
    res: { ok: true, language, groups, published: ranked.slice(0, max), capped: Math.max(0, ranked.length - max), demoted, duplicates, questions: questions.slice(0, MAX_QUESTIONS), suggestions, notes, calls: a.calls.map((c) => c.id), call_families: callFamilies },
  };
}

export const MAX_CANDIDATE_REPLAYS = 3;

/**
 * The answer of the model for one candidate: `{"guardrail": {...}, "fixtures": {"bad": [...],
 * "good": [...]}, "rationale": "..."}`, with every fixture path made safe; null when it has not
 * that shape or holds a text that looks like a secret.
 * @param {unknown} answer the answer, as JSON text
 * @returns {{ guardrail: Record<string, any>, fixtures: { bad: { path: string, content: string }[], good: { path: string, content: string }[] }, rationale: string } | null}
 */
export function parseCandidateAnswer(answer) {
  let doc;
  try {
    doc = typeof answer === 'string' ? JSON.parse(answer) : answer;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const g = doc.guardrail;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return null;
  if (!doc.fixtures || typeof doc.fixtures !== 'object') return null;
  const lists = [doc.fixtures.bad, doc.fixtures.good ?? []];
  if (!lists.every(Array.isArray) || lists.reduce((n, l) => n + l.length, 0) > MAX_CANDIDATE_FILES) return null;
  /** @param {unknown} list @returns {{ path: string, content: string }[] | null} */
  const files = (list) => {
    if (!Array.isArray(list)) return null;
    /** @type {{ path: string, content: string }[]} */
    const out = [];
    for (const f of list) {
      if (!f || typeof f !== 'object' || typeof f.path !== 'string' || typeof f.content !== 'string') return null;
      if (UNSAFE_PATH_CHARACTER.test(f.path)) return null;
      try {
        out.push({ path: toPosixPath(f.path), content: f.content });
      } catch (err) {
        if (err instanceof PathError) return null;
        throw err;
      }
    }
    return out;
  };
  const bad = files(doc.fixtures.bad);
  const good = files(doc.fixtures.good ?? []);
  if (bad === null || good === null || !writableTree(bad) || !writableTree(good)) return null;
  if (Buffer.byteLength(recordText(g)) > MAX_CANDIDATE_BYTES) return null;
  const sizes = [...bad, ...good].map((f) => Buffer.byteLength(f.content));
  if (sizes.some((n) => n > MAX_FIXTURE_BYTES) || sizes.reduce((a, b) => a + b, 0) > MAX_FIXTURES_BYTES) return null;
  const rationale = typeof doc.rationale === 'string' ? doc.rationale : '';
  if ([rationale, ...bad.flatMap((f) => [f.path, f.content]), ...good.flatMap((f) => [f.path, f.content])].some(looksSecret)) return null;
  return { guardrail: g, fixtures: { bad, good }, rationale };
}

/** The longest name of one part of a fixture path, in bytes. */
export const MAX_NAME_BYTES = 255;

/** The most fixture files of a candidate, in both trees together. */
export const MAX_CANDIDATE_FILES = 64;

/** Characters that no fixture path may hold: DEL, the C1 controls, the line and paragraph separators, zero-width and direction characters. */
const UNSAFE_PATH_CHARACTER = /[\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

/**
 * @param {{ path: string }[]} tree
 * @returns {boolean} whether the tree holds a file and its files can all be written on any file
 * system: compared without case and in the composed form, no path is another or a directory of
 * another; no part is `.git` in any case or longer than MAX_NAME_BYTES. Linear in the paths.
 */
function writableTree(tree) {
  if (tree.length === 0) return false;
  /** @type {Set<string>} */
  const files = new Set();
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const f of tree) {
    const parts = f.path.normalize('NFC').toLowerCase().split('/');
    if (parts.some((part) => part === '.git' || Buffer.byteLength(part) > MAX_NAME_BYTES)) return false;
    const key = parts.join('/');
    if (files.has(key) || dirs.has(key)) return false;
    files.add(key);
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (files.has(dir)) return false;
      dirs.add(dir);
    }
  }
  return true;
}

/**
 * @param {unknown} guardrail
 * @returns {string} the text of the candidate file
 */
function recordText(guardrail) {
  return `${JSON.stringify(guardrail, null, 2)}\n`;
}

/**
 * The reason a candidate that validateCandidate refused is dropped: its message when the
 * candidate is in a known state other than proposed (no text of the model), else `invalid candidate`.
 * @param {Record<string, any>} guardrail
 * @param {string[]} problems
 * @returns {string}
 */
function refusal(guardrail, problems) {
  const state = guardrail.state;
  return state !== CANDIDATE_STATE && typeof state === 'string' && /** @type {readonly string[]} */ (STATES).includes(state) ? /** @type {string} */ (problems[0]) : 'invalid candidate';
}

/**
 * Write the record and the fixture trees of a candidate into a new directory outside the
 * repository: `candidate.json`, `fixtures/bad/...` and `fixtures/good/...`.
 * @param {{ guardrail: Record<string, any>, fixtures: { bad: { path: string, content: string }[], good: { path: string, content: string }[] } }} c
 * @param {string} dir
 * @returns {{ file: string, fixtures: string }}
 */
function writeCandidate(c, dir) {
  const file = join(dir, 'candidate.json');
  writeFileSync(file, recordText(c.guardrail));
  const fixtures = join(dir, 'fixtures');
  for (const side of /** @type {const} */ (['bad', 'good'])) {
    mkdirSync(join(fixtures, side), { recursive: true });
    for (const f of c.fixtures[side]) {
      const target = join(fixtures, side, ...f.path.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
  }
  return { file, fixtures };
}

/**
 * The length of the comment that publishing posts for a candidate: its two markers (with a run
 * id of 64 hex digits) and the candidate note around the body.
 * @param {string} id
 * @param {string} body
 * @param {'en' | 'zh' | undefined} language
 * @returns {number}
 */
function candidateCommentLength(id, body, language) {
  return `<!-- square2:candidate:${id} -->\n<!-- square2:candidate-run:${'0'.repeat(64)} -->\n${renderCandidateNote(id, body, language)}`.length;
}

/**
 * The longest comment that publishing could post for a candidate, known before its replay: the
 * replay names the commit that brought the defect, and the body and the note may be rendered in
 * either language.
 * @param {{ id: string }} guardrail
 * @param {{ bad: { path: string, content: string }[], good: { path: string, content: string }[] }} fixtures
 * @param {number} issue
 * @param {string} commit
 * @returns {number}
 */
function longestCandidateComment(guardrail, fixtures, issue, commit) {
  const languages = /** @type {const} */ (['en', 'zh']);
  return Math.max(...languages.flatMap((body) => languages.map((note) => candidateCommentLength(guardrail.id, renderCandidateComment({ candidate: { guardrail, fixtures }, report: { commit: { sha: commit } }, issue, language: body }), note))));
}

/**
 * Candidates: one JSON guardrail record in state proposed with its fixtures, for a confirmed issue
 * the context named; only of the engine `pattern`, deduplicated by pattern and scope, at most
 * MAX_CANDIDATE_REPLAYS replayed (checkout with history) through evaluateCandidate of the learn
 * layer with the commit that brought the defect. The record and its fixtures are written into a
 * temporary directory outside the repository, which goes on every path. A candidate is posted only
 * when the outcome says so; every other one is counted under its reason.
 * @param {{ context: any, analysis: import('../review/run.mjs').Analysis, root: string, model: import('../model/load.mjs').Model, replay?: import('../learn/replay.mjs').replay, run?: import('../base/process.mjs').Run, today?: string }} a
 * @returns {Promise<{ posted: { key: string, rule_id: string, body: string, fires_born_from: boolean, fires_parent: boolean }[], dropped: Record<string, number> }>}
 */
export async function candidatesFrom(a) {
  const targets = new Map((Array.isArray(a.context.candidate_prompts) ? a.context.candidate_prompts : []).map((/** @type {any} */ cp) => [cp.issue.number, cp.issue]));
  const ids = a.model.guardrails.map((g) => g.id);
  /** @type {{ key: string, rule_id: string, body: string, fires_born_from: boolean, fires_parent: boolean }[]} */
  const posted = [];
  /** @type {Record<string, number>} */
  const dropped = {};
  const drop = (/** @type {string} */ reason) => { dropped[reason] = (dropped[reason] ?? 0) + 1; };
  for (const sk of Array.isArray(a.context.candidate_skipped) ? a.context.candidate_skipped : []) drop(String(sk?.reason ?? 'born_from unknown'));
  const seen = new Set();
  let replays = 0;
  for (const c of a.analysis.candidates) {
    const issue = targets.get(c.issue);
    if (!issue) {
      drop('not a prepared target');
      continue;
    }
    if (c.answer === null) {
      drop('no answer');
      continue;
    }
    if (typeof issue.born_from !== 'string' || issue.born_from === '') {
      drop('born_from unknown (blame failed)');
      continue;
    }
    const parsed = parseCandidateAnswer(c.answer);
    if (parsed === null) {
      drop('invalid candidate');
      continue;
    }
    const valid = validateCandidate(parsed.guardrail, { existingIds: ids, commit: issue.born_from });
    if (!valid.ok) {
      drop(refusal(parsed.guardrail, valid.problems));
      continue;
    }
    const check = /** @type {Record<string, any>} */ (valid.guardrail.check ?? {});
    if (valid.guardrail.kind !== 'engine' || check.engine !== 'pattern') {
      drop('not a pattern rule');
      continue;
    }
    if (longestCandidateComment(valid.guardrail, parsed.fixtures, issue.number, issue.born_from) > MAX_BODY) {
      drop('invalid candidate');
      continue;
    }
    const opts = /** @type {any} */ (check.options ?? {});
    const dedupe = canonicalStringify([opts.pattern ?? null, opts.flags ?? null, opts.require_absent ?? null, [...(valid.guardrail.scope ?? [])].sort()]);
    const dir = mkdtempSync(join(tmpdir(), 'square2-candidate-'));
    const guard = onInterrupt(() => rmSync(dir, { recursive: true, force: true }));
    /** @type {string[]} */
    const notices = [];
    /** @type {import('../learn/candidate.mjs').CandidateOutcome | null} */
    let outcome = null;
    /** @type {string | null} */
    let failed = null;
    /** @type {string | null} */
    let skipped = null;
    try {
      /** @type {{ file: string, fixtures: string } | null} */
      let written = null;
      try {
        written = writeCandidate(parsed, dir);
      } catch (err) {
        if (!isOsError(err)) throw err;
      }
      if (written === null) skipped = 'invalid candidate';
      else if (seen.has(dedupe)) skipped = 'duplicate pattern and scope';
      else if (replays >= MAX_CANDIDATE_REPLAYS) {
        seen.add(dedupe);
        skipped = 'replay limit reached';
      } else {
        seen.add(dedupe);
        replays++;
        outcome = await evaluateCandidate({
          root: a.root,
          candidate: written.file,
          fixtures: written.fixtures,
          commit: issue.born_from,
          notice: (line) => notices.push(line),
          ...(a.replay ? { replay: a.replay } : {}),
          ...(a.run ? { run: a.run } : {}),
          ...(a.today ? { today: a.today } : {}),
        });
      }
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      failed = err.line;
    } finally {
      await guard.finish();
    }
    if (skipped !== null) {
      drop(skipped);
      continue;
    }
    if (outcome !== null && outcome.post) {
      const report = /** @type {NonNullable<(typeof outcome.replays)[number]['result']>} */ (outcome.replays[0]?.result).report;
      const body = renderCandidateComment({ candidate: { guardrail: valid.guardrail, fixtures: parsed.fixtures }, report, issue: issue.number, language: a.context.language });
      if (candidateCommentLength(valid.guardrail.id, body, a.context.language) > MAX_BODY) {
        drop('invalid candidate');
        continue;
      }
      posted.push({ key: issue.key, rule_id: valid.guardrail.id, body, fires_born_from: true, fires_parent: false });
      continue;
    }
    const said = [...notices, ...(outcome?.lines ?? []), ...(outcome?.replays ?? []).map((r) => r.error ?? ''), failed ?? ''];
    if (said.some((l) => l.includes('S2-PATTERN-TIMEOUT'))) drop('pattern timeout');
    else if (failed !== null || outcome === null || outcome.reason === 'replay failed') drop('replay failed');
    else drop(outcome.reason);
  }
  return { posted, dropped };
}

/**
 * The nonce of a test publication: --nonce, else the workflow run id, else the time.
 * @param {Invocation['values']} values
 * @param {Io} io
 * @returns {string}
 */
function testNonce(values, io) {
  const given = text(values, 'nonce');
  return given !== undefined && given !== '' ? given : io.env.GITHUB_RUN_ID ?? `${(io.now ?? new Date()).getTime()}`;
}

/**
 * `square2 review prepare|run|validate|publish|guard-env`, after the command table read the
 * arguments and checked the vendored copy; every subcommand but run and guard-env gets the model.
 * @param {'prepare' | 'run' | 'validate' | 'publish' | 'guard-env'} sub
 * @param {Invocation} inv
 * @returns {Promise<0 | 1 | 2>}
 */
export async function reviewCommand(sub, inv) {
  const { io, values } = inv;
  const roots = [inv.root, io.cwd];
  /** @param {string[]} lines */
  const out = (lines) => { for (const l of lines) io.stdout(l + '\n'); };
  /** @param {string[]} lines */
  const err = (lines) => { for (const l of lines) io.stderr(l + '\n'); };
  try {
    if (sub === 'guard-env' || sub === 'run') {
      const found = credentialsInEnv(io.env);
      if (found.length > 0) {
        out([formatDiagnostic('S2-REVIEW-CREDENTIALS', `the model step has GitHub credentials in its environment: ${found.join(', ')}`, 'remove them from this job (permissions: {}, no checkout, no env token)')]);
        return 1;
      }
      if (sub === 'guard-env') {
        out(['guard-env: no GitHub credentials in the environment']);
        return 0;
      }
      return await runCommand(values, io, out);
    }
    const model = modelOf(inv);
    const root = inv.root;
    const impl = { ...DEFAULT_REVIEW, ...(io.review ?? {}) };

    if (sub === 'prepare') {
      const pr = text(values, 'pr');
      const from = text(values, 'from');
      const to = text(values, 'to');
      /** @type {{ number: number, base: string, head: string } | undefined} */
      let prRange;
      const base = text(values, 'base');
      const head = text(values, 'head');
      if (pr === undefined && (base !== undefined || head !== undefined)) throw new CommandError(formatDiagnostic('S2-USAGE', `${base !== undefined ? '--base' : '--head'} belongs to --pr`, 'pass --pr <n> with --base <sha> and --head <sha>, or leave them out'));
      if (pr !== undefined) {
        if (!/^\d+$/.test(pr) || !base || !head) throw new CommandError(formatDiagnostic('S2-USAGE', '--pr needs a number plus --base <sha> and --head <sha>', 'pass the pull request number, its base and head commits'));
        prRange = { number: Number(pr), base, head };
      }
      if (from !== undefined && to === undefined) throw new CommandError(formatDiagnostic('S2-USAGE', '--from needs --to', 'pass both ends of the range'));
      if (prRange && (from !== undefined || to !== undefined)) throw new CommandError(formatDiagnostic('S2-USAGE', '--pr cannot be combined with --from/--to', 'review either a pull request or an explicit range'));
      const settingErrors = reviewConfig(model.review).errors;
      if (settingErrors.length > 0) throw new PrepareError(`review config: ${settingErrors.join('; ')}`);
      let lastReviewedSha = null;
      /** @type {Awaited<ReturnType<typeof reviewTargets>>} */
      let targets = { open: [], confirmed: [], unborn: [] };
      if (io.env.GITHUB_TOKEN) {
        const gh = github(io, values);
        lastReviewedSha = (await new StateIssue(gh).read()).last_reviewed_sha;
        targets = await reviewTargets(gh);
      } else if (to === undefined && pr === undefined) err(['note: GITHUB_TOKEN not set; no state issue read, the range starts 24 hours back']);
      else err(['note: GITHUB_TOKEN not set; no open issues read (no targets, no resolution pass, no rule candidates)']);
      const given = text(values, 'out') ?? 'square2-review';
      const paths = contextPaths(resolve(io.cwd, given));
      const context = await impl.prepare({
        repoRoot: root, settings: { review: model.review, policy: model.policy, guardrails: model.guardrails }, branch: text(values, 'branch') ?? io.env.GITHUB_REF_NAME, lastReviewedSha, env: io.env, now: io.now ?? new Date(),
        outDir: paths.dir, openIssues: targets.open, candidateTargets: targets.confirmed, pr: prRange, from, to,
      });
      if (context && typeof context === 'object' && context.skip !== true && targets.unborn.length > 0) context.candidate_skipped = targets.unborn;
      writeJson(paths.file, context);
      const empty = context && typeof context === 'object' && (context.skip === true || (context.range && context.range.from_sha === context.range.to_sha));
      out([empty ? 'review prepare: nothing new since the last review; no model call needed' : `review prepare: context written to ${shownPath(contextPaths(given).file)}`]);
      return 0;
    }

    const paths = contextPaths(resolve(io.cwd, text(values, 'context') ?? 'square2-review'));
    const context = readJson(paths.file, 'review context', shownPath(contextPaths(text(values, 'context') ?? 'square2-review').file));
    if (context && typeof context === 'object' && context.skip === true) {
      const reason = String(context.reason ?? 'nothing to review');
      out([`review ${sub}: skipped by prepare (${reason}); nothing published, state unchanged`]);
      if (sub === 'publish' && context.skip_kind === 'budget' && model.review?.skip_note === true && io.env.GITHUB_TOKEN) {
        const toSha = String(context.range?.to_sha ?? '');
        const scope = values.test === true ? `:test-${sha256Hex(`skip\0${testNonce(values, io)}`).slice(0, 16)}` : '';
        const marker = `<!-- square2:skip:${toSha.replace(/[^0-9a-f]/g, '')}${scope} -->`;
        await new StateIssue(github(io, values)).commentOnce(marker, `${marker}\nsquare² review skipped at \`${toSha.slice(0, 12).replace(/[^0-9a-f]/g, '')}\`: no group fits the input budget, even with a trimmed diff.\n`);
      }
      stepSummary(io, renderStepSummary({ status: 'skipped', reason }));
      return 0;
    }
    const analysis = readAnalysis(resolve(io.cwd, text(values, 'analysis') ?? 'square2-analysis'), context);
    const configured = reviewConfig(model.review).config.reviewers;
    const derived = await rederive({ context, analysis, validate: impl.validate, root, allowSameFamily: values['allow-same-family'] === true, reviewers: configured });

    if (sub === 'validate') {
      if (!derived.ok) {
        out(derived.errors.map((/** @type {string} */ e) => formatDiagnostic('S2-REVIEW-INVALID', e, 'nothing is published; fix the prompt or re-run the analysis')));
        stepSummary(io, renderStepSummary({ status: 'review-error', errors: derived.errors, usage: analysis.usage.usage }));
        return 1;
      }
      const review = /** @type {any} */ (derived.review);
      writeJson(resolve(io.cwd, text(values, 'out') ?? join(paths.dir, 'review.json')), { ...review, resolutions: derived.resolutions });
      out([`review validate: ok, ${review.published.length} finding(s), demoted: ${review.demoted.length}${review.notes.length > 0 ? `, notes: ${review.notes.length}` : ''}`]);
      return 0;
    }

    if (!derived.ok) {
      out(derived.errors.map((/** @type {string} */ e) => formatDiagnostic('S2-REVIEW-INVALID', e, 'nothing is published; fix the prompt or re-run the analysis')));
      out(['review publish: the review did not validate (review-error); nothing published']);
      stepSummary(io, renderStepSummary({ status: 'review-error', errors: derived.errors, usage: analysis.usage.usage }));
      return 1;
    }
    const review = /** @type {any} */ (derived.review);
    const gh = github(io, values);
    const settings = publishSettings(model.review, model.policy);
    const branch = typeof review.branch === 'string' && review.branch !== '' ? review.branch : text(values, 'branch') ?? settings.branch;
    const prRun = typeof review.range.branch_or_pr === 'string' && review.range.branch_or_pr.startsWith('pr:');
    const testRun = values.test === true;
    if (!prRun && !testRun) {
      const wanted = settings.branch;
      if (branch !== wanted) throw new CommandError(formatDiagnostic('S2-PUBLISH-BRANCH', `the review is of branch ${branch}, not the configured branch ${wanted}`, 'publish only reviews of the configured branch (or a pull request, or pass --test)'));
    }
    const toSha = String(review.range.to_sha);
    const state = new StateIssue(gh);
    const git = io.gitOps ?? apiGitOps(gh);
    // a test publication is scoped to its nonce: its own run id and issue keys, never the production state
    const nonce = testRun ? testNonce(values, io) : undefined;
    const runId = testRun ? sha256Hex(canonicalStringify({ kind: 'review-test', input_id: review.input_id, nonce })) : String(review.input_id);
    let published = false;
    if (!testRun && (await state.read()).published_input_ids.includes(review.input_id)) {
      out([`review publish: input ${review.input_id.slice(0, 12)} already published; nothing to do`]);
    } else {
      const isPr = prRun;
      /** @type {string | null} */
      let head;
      let current;
      if (isPr) {
        const n = Number(review.range.branch_or_pr.slice(3));
        head = git.pullHead ? await git.pullHead(root, n) : await gh.pullHead(n);
        current = head === toSha;
      } else {
        head = await git.liveHead(root, branch);
        current = head !== null && (await git.isAncestor(root, toSha, head));
      }
      if (!current) {
        out([isPr
          ? `review publish: pull request ${review.range.branch_or_pr.slice(3)} moved to ${head ? head.slice(0, 12) : 'an unknown head'} since ${toSha.slice(0, 12)}; skipped, state not advanced`
          : `review publish: ${toSha.slice(0, 12)} is no longer an ancestor of ${branch} (${head ? head.slice(0, 12) : 'unknown head'}); skipped, state not advanced`]);
      } else {
        const cands = await candidatesFrom({ context, analysis, root, model, replay: io.replay, run: io.run, today: inv.today?.() });
        const found = reviewItems(review);
        const items = testRun ? Object.assign(found.map((i) => ({ ...i, key: gateKey(i.key, nonce), labels: [...i.labels, TEST_LABEL] })), { rejected: found.rejected }) : found;
        const usage = review.usage && typeof review.usage === 'object' ? review.usage : null;
        const price = priceTable(model.review);
        const cost = usage && price ? { amount: estimateCost(usage, price), currency: price.currency } : null;
        const res = await publish({
          gh,
          state,
          run: { kind: 'review', inputId: runId, branch, sha: toSha, language: review.language === 'zh' ? 'zh' : 'en', test: testRun },
          items,
          cap: settings.cap,
          notify: settings.notify,
          resolved: derived.resolutions,
          retarget: (Array.isArray(context.open_issues) ? context.open_issues : []).filter((/** @type {any} */ o) => typeof o.renamed_from === 'string' && typeof o.path === 'string' && typeof o.key === 'string').map((/** @type {any} */ o) => ({ key: o.key, path: o.path })),
          candidates: cands.posted,
          extras: {
            notes: Array.isArray(review.notes) ? review.notes.map((/** @type {any} */ n) => ({ severity: n.severity, path: n.path, line: n.line, title: n.title })) : [],
            demoted: review.demoted.length,
            rejected: items.rejected ?? 0,
            candidatesDropped: cands.dropped,
            capped: Number(review.capped ?? 0),
            questions: review.questions,
            suggestions: review.suggestions,
            sameFamily: review.same_family === true,
            usage,
            cost,
          },
        });
        const explicit = context.explicit_range === true;
        const rewritten = context.history_rewritten === true;
        /** @param {string | null} last @returns {Promise<boolean>} may the state move from `last` to to_sha */
        const mayMove = async (last) => {
          if (isPr || explicit || testRun || last === null || last === toSha) return true;
          if (!rewritten) return git.isAncestor(root, last, toSha);
          // even after a force-push, never move back: a state already past to_sha stays (a gone sha is no descendant)
          try {
            return !(await git.isAncestor(root, toSha, last));
          } catch (e) {
            if (e instanceof GitHubError && e.status === 404) return true;
            throw e;
          }
        };
        let fresh = await state.reread();
        let forward = testRun || (await mayMove(fresh.last_reviewed_sha));
        // re-read right before writing; when another run moved the state meanwhile, decide again
        for (let i = 0; i < 3 && !testRun; i++) {
          const again = await state.reread();
          if (again.last_reviewed_sha === fresh.last_reviewed_sha) {
            fresh = again;
            break;
          }
          fresh = again;
          forward = await mayMove(fresh.last_reviewed_sha);
        }
        const move = !isPr && !explicit && !testRun && forward;
        if (testRun) err(['note: test publication; the review state is not written']);
        else await state.write(advanceState(fresh, { input_id: review.input_id, last_reviewed_sha: move ? toSha : undefined }));
        if (!forward) err([`note: state already at ${String(fresh.last_reviewed_sha).slice(0, 12)}, which is not an ancestor of ${toSha.slice(0, 12)}; last_reviewed_sha not moved back`]);
        if (rewritten && move) err([`note: history was rewritten; last_reviewed_sha set to ${toSha.slice(0, 12)}`]);
        if (explicit) err(['note: explicit --from/--to range; last_reviewed_sha not moved']);
        printResult(out, res);
        for (const [reason, n] of Object.entries(cands.dropped)) out([`candidates dropped (${escapeLine(reason)}): ${n}`]);
        stepSummary(io, renderStepSummary({ status: 'ok', published: res.created, demoted: review.demoted.length, duplicates: Number(review.duplicates ?? 0), rejected: items.rejected ?? 0, usage, cost, sameFamily: review.same_family === true }));
        published = true;
      }
    }
    if (model.review?.budget !== false) {
      try {
        const b = budgetConfig(model.review ?? {});
        const r = await checkBudget({ gh, state, now: io.now ?? new Date(), monthly: b.monthly, workflows: b.workflows, jobs: b.jobs });
        out([`budget: ${r.minutes} minutes month-to-date, threshold ${Math.round(r.threshold * 10) / 10}${r.warned ? ' (warning posted)' : ''}`]);
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        err([`note: budget check skipped: ${e.message}`]);
      }
    }
    if (!published) stepSummary(io, 'square² review publish: nothing published');
    return 0;
  } catch (e) {
    if (e instanceof CommandError) {
      out([e.diagnostic]);
      return e.code;
    }
    if (e instanceof RunError) {
      out([formatDiagnostic('S2-REVIEW-MODEL', withoutPaths(e.message, roots), e.instead)]);
      return 2;
    }
    if (e instanceof PrepareError) {
      out([formatDiagnostic('S2-REVIEW-PREPARE', withoutPaths(e.message, roots), `fix the range or the review settings in ${REVIEW_FILE}`)]);
      return 2;
    }
    if (e instanceof GitError) {
      out([formatDiagnostic('S2-GIT', withoutPaths(e.message.split('\n')[0] ?? '', roots), 'run inside the repository with the commits fetched (fetch-depth: 0)')]);
      return 2;
    }
    if (e instanceof GitHubError) {
      out([formatDiagnostic('S2-PUBLISH', e.message, 're-run the publish step; it is idempotent and the state was not advanced')]);
      return 2;
    }
    throw e;
  }
}

/**
 * A deployment from the environment (SQ2_REVIEW_MODEL, SQ2_REVIEW_FALLBACK_MODEL)
 * only when it belongs to the selected reviewer's family: when the author
 * trailers moved the selection to an alternate reviewer, a variable naming
 * the primary's deployment is ignored (with a note), never forced.
 * @param {any} context
 * @param {'SQ2_REVIEW_MODEL' | 'SQ2_REVIEW_FALLBACK_MODEL'} name
 * @param {Io} io
 * @returns {string | undefined}
 */
export function ownFamilyEnv(context, name, io) {
  const v = io.env[name];
  if (typeof v !== 'string' || v === '') return undefined;
  const family = context?.reviewer?.family;
  if (typeof family !== 'string' || modelFamily(v, context.reviewers ?? [context.reviewer]) === family) return v;
  io.stderr(`note: ${name}=${v} is not a ${family} deployment (the selected reviewer); ignored\n`);
  return undefined;
}

/**
 * `square2 review run`: the analysis step (no repository, no GitHub credentials).
 * @param {Invocation['values']} values
 * @param {Io} io
 * @param {(lines: string[]) => void} out
 * @returns {Promise<0 | 1 | 2>}
 */
async function runCommand(values, io, out) {
  const givenContext = text(values, 'context') ?? 'square2-review';
  const givenOut = text(values, 'out') ?? 'square2-analysis';
  const paths = contextPaths(resolve(io.cwd, givenContext));
  const outDir = resolve(io.cwd, givenOut);
  const context = readJson(paths.file, 'review context', shownPath(contextPaths(givenContext).file));
  if (context?.skip === true || !context?.range || context.range.from_sha === context.range.to_sha) {
    out([context?.skip_kind === 'budget' ? `review run: skipped (${String(context.reason)}); no model call` : 'review run: nothing new to review; no model call']);
    return 0;
  }
  if (Array.isArray(context.groups) && context.groups.length > 0 && context.groups.every((/** @type {any} */ g) => g.shown === false)) {
    out(['review run: no group fits the input budget; no model call (raise max_input_tokens or narrow the range)']);
    return 0;
  }
  const endpoint = io.env.SQ2_AZURE_OPENAI_ENDPOINT;
  const key = io.env.SQ2_AZURE_OPENAI_API_KEY;
  if ((!endpoint && !io.env.SQ2_LLM_BASE_URL) || !key) throw new CommandError(formatDiagnostic('S2-REVIEW-MODEL', 'SQ2_AZURE_OPENAI_API_KEY and either SQ2_AZURE_OPENAI_ENDPOINT or SQ2_LLM_BASE_URL must be set', 'pass the endpoint (or gateway) variable and the key secret to this step only'));
  const envModel = ownFamilyEnv(context, 'SQ2_REVIEW_MODEL', io);
  const model = (typeof values.model === 'string' && values.model) || envModel || context.reviewer?.model;
  if (typeof model !== 'string' || model === '') throw new CommandError(formatDiagnostic('S2-REVIEW-MODEL', 'no model deployment', 'pass --model <deployment> or set SQ2_REVIEW_MODEL'));
  const fallback = (typeof values['fallback-model'] === 'string' && values['fallback-model']) || ownFamilyEnv(context, 'SQ2_REVIEW_FALLBACK_MODEL', io) || undefined;
  const allow = values['allow-same-family'] === true;
  for (const m of [model, fallback]) {
    const problem = m ? modelProblem(context, m, allow) : null;
    if (problem) throw new CommandError(formatDiagnostic('S2-REVIEW-FAMILY', problem, 'use a deployment of the selected reviewer family, or pass --allow-same-family to accept a same-family review'));
  }
  const res = await runReview({ contextDir: paths.dir, context, model, fallback, endpoint: endpoint ?? "", key, bin: io.env.SQUARE2_CODEX_BIN || 'codex', env: io.env, allowSameFamily: allow });
  if (res.usage.model_used === null) {
    out([formatDiagnostic('S2-REVIEW-MODEL', `the model step failed (${res.usage.attempts.map((a) => `${a.model}: exit ${a.exit_code}`).join(', ')})`, 'check the deployment names and the endpoint; nothing is published')]);
    stepSummary(io, renderStepSummary({ status: 'review-error', errors: ['model step failed'] }));
    return 2;
  }
  writeAnalysis(outDir, res);
  out([`review run: ${res.usage.model_used} answered after ${res.usage.attempts.length} attempt(s); analysis written to ${shownPath(givenOut)}`]);
  return 0;
}
