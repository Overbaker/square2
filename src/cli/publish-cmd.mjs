import { appendFileSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { formatDiagnostic } from '../base/diagnostics.mjs';
import { isOsError } from '../base/process.mjs';
import { validate } from '../base/schema.mjs';
import { runs } from '../model/guardrails.mjs';
import { notifyLogins } from '../review/render.mjs';
import { GitHubError, createGitHub } from '../issues/github.mjs';
import { DEFAULT_MAX_NEW_ISSUES, gateInputId, gateItems, publish } from '../issues/publish.mjs';
import { StateIssue } from '../issues/state.mjs';
import { budgetConfig, checkBudget } from '../issues/budget.mjs';

/**
 * Extra process boundary for the publish commands (tests inject fakes).
 * @typedef {object} PublishIO
 * @property {typeof fetch} [fetch] GitHub REST transport (default: global fetch)
 * @property {GitOps} [gitOps] freshness checks for review publish (default: the GitHub API)
 * @property {import('../learn/replay.mjs').replay} [replay] stands in for the replay of a candidate guardrail (default: the replay of learn/replay.mjs)
 * @property {ReviewImpl} [review] review prepare/validate implementation (default: src/review/*.mjs)
 */

/**
 * @typedef {object} GitOps
 * @property {(repoRoot: string, branch: string) => Promise<string | null>} liveHead current head of the branch on the remote
 * @property {(repoRoot: string, ancestor: string, head: string) => Promise<boolean>} isAncestor ancestor-or-equal
 * @property {(repoRoot: string, pr: number) => Promise<string | null>} [pullHead] current head sha of a pull request (default: the GitHub API)
 */

/**
 * @typedef {object} ReviewImpl
 * @property {(opts: Record<string, unknown>) => Promise<any>} [prepare]
 * @property {(opts: Record<string, unknown>) => Promise<any>} [validate]
 */

/** @typedef {import('./main.mjs').CliIO & PublishIO} Io */

/**
 * One call of a command of the review, of `publish-gate` or of `budget`, as the command table
 * hands it over: the values of its options (a flag is true), the repository and, for every
 * command that reads settings, the model that loaded without a diagnostic.
 * @typedef {object} Invocation
 * @property {Record<string, string | boolean | undefined>} values option names without the dashes
 * @property {Io} io
 * @property {string} root the top level of the repository
 * @property {import('../model/load.mjs').Model | null} model
 * @property {() => string} [today] YYYY-MM-DD
 */

/** @typedef {Readonly<Record<string, { type: 'string' | 'boolean' }>>} OptionTypes the options of a command without the dashes: a value or a flag */

/** The options of `publish-gate`. */
export const PUBLISH_GATE_OPTIONS = /** @type {OptionTypes} */ (Object.freeze({
  report: { type: 'string' },
  branch: { type: 'string' },
  test: { type: 'boolean' },
  nonce: { type: 'string' },
  repo: { type: 'string' },
}));

/** The options of `budget`. */
export const BUDGET_OPTIONS = /** @type {OptionTypes} */ (Object.freeze({ repo: { type: 'string' } }));

export class CommandError extends Error {
  /** @param {string} diagnostic one formatted diagnostic line @param {0 | 1 | 2} [code] */
  constructor(diagnostic, code = 2) {
    super(diagnostic);
    this.diagnostic = diagnostic;
    this.code = code;
  }
}

/**
 * @param {string} given a path from the command line
 * @returns {string} how a line shows it: as given when it is relative, else its last name only
 */
export function shownPath(given) {
  return isAbsolute(given) ? basename(given) : given;
}

/**
 * @param {Invocation['values']} values
 * @param {string} name
 * @returns {string | undefined}
 */
export function text(values, name) {
  const v = values[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * @param {Invocation} inv
 * @returns {import('../model/load.mjs').Model}
 */
export function modelOf(inv) {
  if (inv.model === null) throw new Error('the command needs the model');
  return inv.model;
}

/**
 * GitHub client from GITHUB_TOKEN and GITHUB_REPOSITORY (or --repo).
 * @param {Io} io
 * @param {Invocation['values']} values
 */
export function github(io, values) {
  const token = io.env.GITHUB_TOKEN;
  if (!token) throw new CommandError(formatDiagnostic('S2-PUBLISH', 'GITHUB_TOKEN is not set', 'run this step with `env: GITHUB_TOKEN: ${{ github.token }}` and `issues: write`'));
  const repo = text(values, 'repo') ?? io.env.GITHUB_REPOSITORY;
  if (!repo) throw new CommandError(formatDiagnostic('S2-PUBLISH', 'repository unknown', 'pass --repo owner/name or set GITHUB_REPOSITORY'));
  try {
    return createGitHub({ token, repo, fetch: io.fetch, apiUrl: io.env.GITHUB_API_URL });
  } catch (e) {
    if (e instanceof GitHubError) throw new CommandError(formatDiagnostic('S2-PUBLISH', e.message, 'pass --repo owner/name'));
    throw e;
  }
}

/**
 * Publishing settings: `max_new_issues_per_run`, `notify` and `language` of `.square2/review.json`
 * (null: the file is absent, every default), `branch` of `.square2/policy.json`.
 * @param {Record<string, any> | null} review
 * @param {Record<string, any>} policy
 */
export function publishSettings(review, policy) {
  const r = review ?? {};
  const cap = typeof r.max_new_issues_per_run === 'number' ? r.max_new_issues_per_run : DEFAULT_MAX_NEW_ISSUES;
  const branch = String(policy.branch);
  const language = r.language === 'zh' ? /** @type {const} */ ('zh') : /** @type {const} */ ('en');
  return { cap, notify: notifyLogins(r.notify), branch, language };
}

/**
 * @param {Io} io
 * @param {string} body
 */
export function stepSummary(io, body) {
  const path = io.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, body.endsWith('\n') ? body : body + '\n');
}

/**
 * @param {string} path absolute
 * @param {string} what
 * @param {string} [shown] how a line names the path (default: its last name when it is absolute)
 * @returns {any}
 */
export function readJson(path, what, shown = shownPath(path)) {
  let body;
  try {
    body = readFileSync(path, 'utf8');
  } catch (e) {
    if (!isOsError(e)) throw e;
    throw new CommandError(formatDiagnostic('S2-PUBLISH', `${what} not found at ${shown}`, `pass the ${what} path produced by the previous step`));
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new CommandError(formatDiagnostic('S2-PUBLISH', `${what} at ${shown} is not JSON`, `re-run the step that writes the ${what}`));
  }
}

/**
 * @param {(lines: string[]) => void} out
 * @param {import('../issues/publish.mjs').PublishResult} res
 */
export function printResult(out, res) {
  for (const c of res.changes) out([`${c.action} #${c.number} ${c.label} ${c.title}`]);
  if (res.overflow.length > 0) out([`overflow: ${res.overflow.length} finding(s) listed on the state issue`]);
  out([`published: ${res.changes.length} change(s), ${res.created} created, digest ${res.digest ? 'posted' : 'not posted'}`]);
}

/** @type {import('../base/schema.mjs').SchemaObject | null} */
let reportSchema = null;

/**
 * @param {unknown} report
 * @returns {string | null} why the value is no report of `check` that may be published, or null
 */
export function gateReportProblem(report) {
  reportSchema ??= /** @type {import('../base/schema.mjs').SchemaObject} */ (JSON.parse(readFileSync(new URL('../../schemas/report.v2.json', import.meta.url), 'utf8')));
  const errors = validate(report, reportSchema);
  if (errors.length > 0) {
    const first = /** @type {import('../base/schema.mjs').SchemaError} */ (errors[0]);
    return `the gate report is no report of version 2 (at ${first.pointer || '/'} ${first.message})`;
  }
  const r = /** @type {Record<string, any>} */ (report);
  if (r.command !== 'check') return `the gate report is a report of ${r.command}, not of check`;
  if (r.plan.mode !== 'all') return 'the gate report covers only a part of the guardrails (check --only), so its findings cannot be published';
  return null;
}

/**
 * `square2 publish-gate [--report <path>] [--branch <name>] [--repo <owner/name>] [--test [--nonce <id>]]`
 * @param {Invocation} inv
 * @returns {Promise<0 | 1 | 2>}
 */
export async function publishGateCommand(inv) {
  const { io, values } = inv;
  /** @param {string[]} lines */
  const out = (lines) => { for (const l of lines) io.stdout(l + '\n'); };
  try {
    const model = modelOf(inv);
    const given = text(values, 'report') ?? 'square2-report.json';
    const report = readJson(resolve(io.cwd, given), 'gate report', shownPath(given));
    const problem = gateReportProblem(report);
    if (problem !== null) throw new CommandError(formatDiagnostic('S2-PUBLISH', problem, 'pass the report that `square2 check --report <path>` writes, without --only'));
    if (report.exit_code === 2) {
      out(['publish-gate: the gate could not run (exit_code 2); nothing published']);
      return 0;
    }
    const ref = text(values, 'branch') ?? io.env.GITHUB_REF_NAME;
    if (!ref) throw new CommandError(formatDiagnostic('S2-USAGE', 'publish-gate needs the current branch', 'pass --branch <name> or set GITHUB_REF_NAME'));
    const test = values.test === true;
    const gh = github(io, values);
    const settings = publishSettings(model.review, model.policy);
    const target = settings.branch;
    if (!test && ref !== target) {
      out([`publish-gate: ${ref} is not the configured branch ${target}; nothing published (use --test for a test publication)`]);
      return 0;
    }
    const observed = new Set(report.findings.map((/** @type {any} */ f) => String(f.fingerprint)));
    const head = String(report.head_sha ?? 'unknown');
    const nonce = test ? (text(values, 'nonce') ?? io.env.GITHUB_RUN_ID ?? `${(io.now ?? new Date()).getTime()}`) : undefined;
    const inputId = gateInputId({ repo: gh.repo, branch: ref, head_sha: head, model_digest: String(report.model_digest), test, nonce });
    const running = new Set(model.guardrails.filter(runs).map((g) => g.id));
    const judged = Object.entries(report.guardrails).filter(([id, st]) => running.has(id) && !(/** @type {any} */ (st).unknown === true)).map(([id]) => id);
    const state = new StateIssue(gh, { bodyWriter: false });
    const res = await publish({
      gh,
      state,
      run: { kind: 'gate', inputId, branch: ref, sha: head, test, language: settings.language },
      items: gateItems(report, { test, nonce, language: settings.language }),
      cap: settings.cap,
      notify: settings.notify,
      resolveGate: test ? undefined : { observed, baselined: new Set(model.evidence.baseline.entries.map((e) => e.fingerprint)), rules: new Set(judged) },
    });
    printResult(out, res);
    stepSummary(io, `square² publish-gate: ${res.changes.length} issue change(s), ${res.created} created${res.overflow.length ? `, ${res.overflow.length} overflow` : ''}`);
    return 0;
  } catch (e) {
    if (e instanceof CommandError) {
      out([e.diagnostic]);
      return e.code;
    }
    if (e instanceof GitHubError) {
      out([formatDiagnostic('S2-PUBLISH', e.message, 're-run the publish step; it is idempotent')]);
      return 2;
    }
    throw e;
  }
}

/**
 * Freshness checks through the GitHub API with the publish token: no
 * `ls-remote`, no fetch, works with `persist-credentials: false`.
 * @param {import('../issues/github.mjs').GitHub} gh
 * @returns {GitOps}
 */
export function apiGitOps(gh) {
  return {
    liveHead: (_repoRoot, branch) => gh.branchHead(branch),
    pullHead: (_repoRoot, pr) => gh.pullHead(pr),
    async isAncestor(_repoRoot, ancestor, head) {
      if (ancestor === head) return true;
      const status = await gh.compareStatus(ancestor, head);
      return status === 'ahead' || status === 'identical';
    },
  };
}

/**
 * `square2 budget`: month-to-date minutes of the square² workflows, with a
 * warning on the state issue over the threshold. Missing permissions or a
 * missing workflow degrade to a note (exit 0).
 * @param {Invocation} inv
 * @returns {Promise<0 | 1 | 2>}
 */
export async function budgetCommand(inv) {
  const { io, values } = inv;
  /** @param {string[]} lines */
  const out = (lines) => { for (const l of lines) io.stdout(l + '\n'); };
  try {
    const model = modelOf(inv);
    if (model.review?.budget === false) {
      out(['budget: off (budget: false in .square2/review.json); nothing read']);
      return 0;
    }
    const gh = github(io, values);
    const b = budgetConfig(model.review ?? {});
    try {
      const r = await checkBudget({ gh, state: new StateIssue(gh, { bodyWriter: false }), now: io.now ?? new Date(), monthly: b.monthly, workflows: b.workflows, jobs: b.jobs });
      out([`budget: ${r.minutes} minutes month-to-date, threshold ${Math.round(r.threshold * 10) / 10}${r.warned ? ' (warning posted)' : ''}`]);
      stepSummary(io, `square² budget: ${r.minutes} minutes month-to-date (threshold ${Math.round(r.threshold * 10) / 10})`);
    } catch (e) {
      if (!(e instanceof GitHubError) || ![403, 404].includes(e.status)) throw e;
      out([`note: budget check skipped (${e.status}): ${e.message}`]);
    }
    return 0;
  } catch (e) {
    if (e instanceof CommandError) {
      out([e.diagnostic]);
      return e.code;
    }
    if (e instanceof GitHubError) {
      out([formatDiagnostic('S2-PUBLISH', e.message, 'grant actions: read and issues: write to this step')]);
      return 2;
    }
    throw e;
  }
}
