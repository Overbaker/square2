import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { compareStrings } from '../base/canonical-json.mjs';
import { ClockError, isIsoDate, today as clockToday } from '../base/clock.mjs';
import { ToolError, escapeLine, formatDiagnostic } from '../base/diagnostics.mjs';
import { GitError, listFiles, resolveBase, runGit, snapshotDiff, statusSnapshot } from '../base/git.mjs';
import { matchGlob } from '../base/glob.mjs';
import { cancelledResult, mapConcurrent, onInterrupt, run as processRun, withEnv } from '../base/process.mjs';
import { VERSION } from '../base/version.mjs';
import { excludesOf, fixtureFiles, gitFailure } from '../checks/engine-util.mjs';
import { noticeSink, rootLabels, withoutPaths } from '../base/notices.mjs';
import { REGISTRY_ID, prepareRegistries, preparedProblem } from '../checks/builtin/registries.mjs';
import { CHECKS } from '../checks/index.mjs';
import { FIXTURES_DIR, loadModel, modelDigest } from '../model/load.mjs';
import { classify } from './classify.mjs';
import { finalizeFindings } from './finding.mjs';
import { plan as makePlan } from './plan.mjs';
import { buildReport, decide, outputLines } from './report.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../model/load.mjs').Model} Model */
/** @typedef {import('../base/process.mjs').Run} Run */
/** @typedef {import('../checks/index.mjs').Check} Check */
/** @typedef {import('../checks/index.mjs').CheckContext} CheckContext */
/** @typedef {import('../checks/index.mjs').CheckResult} CheckResult */
/** @typedef {import('./finding.mjs').FinalFinding} FinalFinding */
/** @typedef {import('./classify.mjs').Classification} Classification */
/** @typedef {import('./plan.mjs').Plan} Plan */

/**
 * @typedef {object} CheckOptions
 * @property {string} root the work tree to check
 * @property {readonly string[] | null} [only] guardrail id globs that narrow the plan
 * @property {string | null} [base] the revision to compare reserved files with
 * @property {string} [today] YYYY-MM-DD; default: the clock
 * @property {Run} [run] the process runner; default: base/process.mjs
 * @property {number} [concurrency] how many programs run at once; default: the number of processors
 * @property {(line: string) => void} [notice] called with each notice as it happens
 * @property {(name: string, pkg: string) => string[]} [resolveBin] for tests: how an engine finds a Node tool
 * @property {ReadonlyArray<[string, string]>} [paths] more paths that notices and lines show by a label (a path and its label)
 * @property {'model' | 'plan'} [prepare] when the prepare phase of the registries runs: `model`
 * (the default; check, selftest, baseline) when the model has ARCH-REGISTRY in observe or enforce,
 * whatever `only` selects; `plan` (replay) only when the plan holds ARCH-REGISTRY
 */

/**
 * @typedef {object} CheckRun
 * @property {0 | 1 | 2} exitCode
 * @property {string[]} stdout lines in print order
 * @property {string[]} stderr lines in print order
 * @property {Record<string, unknown>} report the report of schemas/report.v2.json; written by the caller
 * @property {Model | null} model null when the model could not be read at all
 */

/** Printed once when the base that check found by itself is HEAD. */
export const HEAD_BASE_NOTICE = 'notice: the base equals HEAD, so the reserved files are compared with HEAD only; pass --base <ref> to compare committed changes';

const RESERVED_ID = 'ARCH-RESERVED';
const SIDES = /** @type {const} */ (['bad', 'good']);
const HISTORY_INSTEAD = 'fetch the base commit with its history (git fetch --unshallow) or name one with --base <ref>';
const GIT_INSTEAD = 'make sure git works in this repository and run again';
const ENGINE_INSTEAD = 'make the check return { findings, version, unknown } for the guardrails it was given';
const EMPTY = Object.freeze({ findings: [], stale: [], expired: [] });

/**
 * @param {string} message
 * @returns {ToolError}
 */
function engineFailed(message) {
  return new ToolError('S2-ENGINE-FAILED', message, ENGINE_INSTEAD);
}

/**
 * @template T
 * @param {() => Promise<T>} work
 * @param {string} what
 * @param {(line: string) => void} notice gets the lines that a failed git command printed
 * @param {string} root
 * @returns {Promise<T>}
 */
async function gitStep(work, what, notice, root) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof GitError) throw gitFailure(err, what, GIT_INSTEAD, notice, [root]);
    throw err;
  }
}

/**
 * @param {Iterable<string>} lines
 * @returns {string[]}
 */
function sorted(lines) {
  return [...new Set(lines)].sort(compareStrings);
}

/**
 * @param {Iterable<string>} lines
 * @returns {string[]} sorted, every line kept
 */
function ordered(lines) {
  return [...lines].sort(compareStrings);
}

/**
 * The notices in a fixed order: the groups (the lines of one program, or one line of the tool) sorted
 * by their text, two equal groups once, the lines of each group in their order; the lines of `kept`
 * are sorted in among them, every one kept.
 * @param {ReadonlyArray<readonly string[]>} groups
 * @param {readonly string[]} [kept]
 * @returns {string[]}
 */
function noticeOrder(groups, kept = []) {
  /** @type {Map<string, readonly string[]>} */
  const unique = new Map();
  for (const g of groups) unique.set(g.join('\n'), g);
  /** @type {Array<[string, readonly string[]]>} */
  const all = [...unique.entries(), ...kept.map((l) => /** @type {[string, readonly string[]]} */ ([l, [l]]))];
  return all.sort((a, b) => compareStrings(a[0], b[0])).flatMap(([, lines]) => lines);
}

/**
 * Run tasks with at most `limit` at once. Every task ends before an error that is no ToolError is
 * thrown again; a ToolError of a task is given to `failed`.
 * @param {Array<() => Promise<void>>} tasks
 * @param {number} limit
 * @param {(err: ToolError) => void} failed
 */
async function settle(tasks, limit, failed) {
  /** @type {unknown[]} */
  const fatal = [];
  await mapConcurrent(tasks, async (task) => {
    try {
      await task();
    } catch (err) {
      if (err instanceof ToolError) failed(err);
      else fatal.push(err);
    }
  }, limit);
  if (fatal.length > 0) throw fatal[0];
}

/**
 * @typedef {Run & { idle: () => Promise<void>, close: () => void }} BoundedRun
 */

/** The standard error of the result that a closed runner gives instead of starting a program. */
export const RUN_ENDED = 'square2: the run has ended, so this program was not started';

/** @returns {import('../base/process.mjs').RunResult} */
function endedResult() {
  return { code: null, signal: null, stdout: '', stderr: RUN_ENDED };
}

/**
 * A runner that lets at most `limit` programs run at once over every caller. A caller that waits
 * holds no place. After `close` no program starts: a later call and a call that still waits for a
 * place get a result with no exit code and no signal whose standard error is RUN_ENDED, which every
 * caller takes as a failure of the tool. A call with a `cancelled` predicate (of its options) asks
 * it once it has a place, after one turn of the event loop, so that the caller whose program gave
 * the place back has read that result first; when it holds, the call gives the place back and
 * starts no program, and it settles with the result of `cancelledResult` (`cancelled: true`, no exit
 * code, no signal, empty outputs), which a caller tells apart from a program by that field. `idle` resolves when
 * no call is left. A limit that is no safe integer of at least 1 is a RangeError.
 * @param {Run} inner
 * @param {number} limit
 * @returns {BoundedRun}
 */
export function boundedRun(inner, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError(`the limit of programs must be a safe integer of at least 1, not ${String(limit)}`);
  let active = 0;
  let pending = 0;
  let closed = false;
  /** @type {Array<(go: boolean) => void>} */
  let waiting = [];
  /** @type {Array<() => void>} */
  let idlers = [];
  /** @returns {Promise<boolean>} whether the caller got a place */
  const acquire = () => {
    if (active < limit) {
      active++;
      return Promise.resolve(true);
    }
    return new Promise((/** @type {(go: boolean) => void} */ resume) => { waiting.push(resume); });
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next(true);
    else active--;
  };
  /** @type {Run} */
  const bounded = async (argv, opts) => {
    if (closed) return endedResult();
    pending++;
    try {
      const go = await acquire();
      if (!go) return endedResult();
      try {
        if (closed) return endedResult();
        if (opts.cancelled) {
          await new Promise((/** @type {(value: void) => void} */ turn) => { setImmediate(turn); });
          if (closed) return endedResult();
          if (opts.cancelled() === true) return cancelledResult();
        }
        return await inner(argv, opts);
      } finally {
        release();
      }
    } finally {
      pending--;
      if (pending === 0) {
        const wake = idlers;
        idlers = [];
        for (const w of wake) w();
      }
    }
  };
  const close = () => {
    closed = true;
    const left = waiting;
    waiting = [];
    for (const resume of left) resume(false);
  };
  const idle = async () => {
    while (pending > 0) await new Promise((/** @type {(value: void) => void} */ wake) => { idlers.push(wake); });
  };
  return Object.assign(bounded, { idle, close });
}

/**
 * @param {string} root
 * @returns {Promise<string | null>} the commit of HEAD, or null in a repository without commits
 */
async function headCommit(root) {
  try {
    const r = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return r.code === 0 ? r.stdout.trim() : null;
  } catch (err) {
    if (err instanceof GitError) return null;
    throw err;
  }
}

/**
 * @param {string} root
 * @param {string} ref
 * @param {(line: string) => void} notice
 * @returns {Promise<string | null>}
 */
async function commitOf(root, ref, notice) {
  const r = await gitStep(() => runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]), 'resolving the base', notice, root);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * The base of the reserved-file check: the merge base of HEAD and the named revision, else of HEAD
 * and `origin/<branch>`, else of HEAD and the default branch of the remote; null when none exists.
 * So the base is always an ancestor of HEAD.
 * @param {string} root
 * @param {string | null | undefined} named
 * @param {unknown} branch
 * @param {(line: string) => void} notice
 * @returns {Promise<string | null>}
 */
async function chooseBase(root, named, branch, notice) {
  const head = await headCommit(root);
  /** @type {string | null} */
  let target = null;
  if (named !== undefined && named !== null) {
    try {
      target = await resolveBase(root, { base: named });
    } catch (err) {
      if (err instanceof GitError) throw new ToolError('S2-HISTORY', `the base ${JSON.stringify(named)} does not name a commit of this repository`, HISTORY_INSTEAD);
      throw err;
    }
  } else {
    if (typeof branch === 'string' && branch !== '') target = await commitOf(root, `refs/remotes/origin/${branch}`, notice);
    target ??= await commitOf(root, 'refs/remotes/origin/HEAD', notice);
  }
  if (target === null) return null;
  const shown = named ?? target;
  if (head === null) {
    if (named !== undefined && named !== null) throw new ToolError('S2-HISTORY', `HEAD has no commit, so the base ${JSON.stringify(shown)} has no merge base with it`, 'commit first, then run again');
    return null;
  }
  const merge = await gitStep(() => runGit(root, ['merge-base', head, target]), 'resolving the base', notice, root);
  if (merge.code !== 0) {
    if (named !== undefined && named !== null) throw new ToolError('S2-HISTORY', `the base ${JSON.stringify(shown)} and HEAD have no merge base`, HISTORY_INSTEAD);
    return null;
  }
  const base = merge.stdout.trim();
  if (base === head && (named === undefined || named === null)) notice(HEAD_BASE_NOTICE);
  return base;
}

/**
 * @param {unknown} result
 * @param {string} name
 * @returns {CheckResult}
 */
function checkedResult(result, name) {
  const r = /** @type {Record<string, unknown> | null} */ (result);
  if (r === null || typeof r !== 'object' || !Array.isArray(r.findings) || typeof r.version !== 'string' || !Array.isArray(r.unknown) || !r.unknown.every((id) => typeof id === 'string')) {
    throw engineFailed(`the check ${name} returned no result of the form { findings, version, unknown }`);
  }
  return /** @type {CheckResult} */ (r);
}

/**
 * @param {CheckResult} result
 * @param {string} name
 * @param {readonly Guardrail[]} guardrails the guardrails the check was given
 * @returns {string[]} the unknown ids, sorted
 */
function unknownOf(result, name, guardrails) {
  const own = new Set(guardrails.map((g) => g.id));
  const stranger = result.unknown.find((id) => !own.has(id));
  if (stranger !== undefined) throw engineFailed(`the check ${name} lists the guardrail ${stranger} as unknown, which it was not given`);
  return sorted(result.unknown);
}

/**
 * The outcome of one check on the tree: its result checked, the findings of the guardrails it
 * could not judge dropped, the others finalized with the guardrails of the check.
 * @param {string} name
 * @param {Guardrail[]} guardrails
 * @param {unknown} raw what the check returned
 * @returns {Outcome}
 */
export function outcomeOf(name, guardrails, raw) {
  const result = checkedResult(raw, name);
  const unknown = unknownOf(result, name, guardrails);
  const findings = finalizeFindings(/** @type {any} */ (withoutUnknown(result.findings, new Set(unknown))), guardrails);
  return { name, guardrails, findings, unknown, version: result.version };
}

/**
 * @param {readonly unknown[]} findings
 * @param {ReadonlySet<string>} unknown
 * @returns {unknown[]} the findings without those of the guardrails that were not judged
 */
function withoutUnknown(findings, unknown) {
  return findings.filter((f) => {
    const id = f !== null && typeof f === 'object' ? /** @type {{ guardrail?: unknown }} */ (f).guardrail : undefined;
    return !(typeof id === 'string' && unknown.has(id));
  });
}

/**
 * @param {string} id
 * @param {string} side
 * @returns {string}
 */
function fixtureDir(id, side) {
  return `${FIXTURES_DIR}/${id}/${side}/`;
}

/**
 * @param {Model} model
 * @param {string} root the fixture tree
 * @returns {Promise<string>} ` (… matches the exclude …)` when a file of the tree matches a global exclude, else ''
 */
async function excludeHint(model, root) {
  const excludes = excludesOf(model);
  for (const file of await fixtureFiles(root)) {
    const glob = excludes.find((g) => matchGlob(file, g));
    if (glob !== undefined) return `; its file ${file} matches the exclude ${JSON.stringify(glob)} (policy.generated, the vendored copy or a default), so no engine reads it`;
  }
  return '';
}

/**
 * @param {Model} model
 * @param {Guardrail} g
 * @returns {string} for a guardrail of the engine eslint in a repository that has eslint-plugin-oxlint,
 *   the reason why its rule may be off; else ''
 */
function oxlintPluginHint(model, g) {
  const engine = g.kind === 'engine' ? /** @type {{ engine?: unknown } | undefined} */ (g.check)?.engine : undefined;
  if (engine !== 'eslint' || !existsSync(join(model.root, 'node_modules', 'eslint-plugin-oxlint', 'package.json'))) return '';
  return '; the repository has eslint-plugin-oxlint, which turns off the ESLint rules that Oxlint also has: check such a rule with the engine oxlint';
}

/**
 * @typedef {object} Runtime
 * @property {string} root
 * @property {Model} model
 * @property {number} concurrency
 * @property {(name: string) => Run} runFor the runner of one check
 * @property {(line: string) => void} notice
 * @property {((name: string, pkg: string) => string[]) | undefined} resolveBin
 */

/**
 * @param {Runtime} rt
 * @param {Omit<CheckContext, 'model' | 'notice' | 'run' | 'resolveBin'>} fields
 * @param {string} name
 * @returns {CheckContext}
 */
function contextOf(rt, fields, name) {
  /** @type {CheckContext} */
  const ctx = { ...fields, model: rt.model, run: rt.runFor(name), notice: rt.notice };
  if (rt.resolveBin) ctx.resolveBin = rt.resolveBin;
  return ctx;
}

/**
 * The verdict of one fixture tree: a bad tree must give a finding of its guardrail, a good tree
 * none; a guardrail that the check lists as unknown could not be judged. A result that is no result
 * of the check interface, an unknown id that the check was not given, and a finding of another
 * guardrail are S2-ENGINE-FAILED.
 * @param {Model} model
 * @param {{ guardrail: Guardrail, side: 'bad' | 'good', root: string }} target
 * @param {unknown} result what the check returned for the tree
 * @param {string} name the check
 * @returns {Promise<string[]>} the failure lines, empty when the tree behaves
 */
export async function judgeFixture(model, target, result, name) {
  const g = target.guardrail;
  const r = checkedResult(result, name);
  const where = fixtureDir(g.id, target.side);
  if (unknownOf(r, name, [g]).includes(g.id)) {
    return [formatDiagnostic('S2-SELFTEST', `${g.id} could not be judged on ${where} (the check ${name} lists it as unknown)`, 'see the notice of the check, make the guardrail cheaper to evaluate, or simplify the fixture')];
  }
  const found = finalizeFindings(r.findings, [g]);
  if (target.side === 'bad' && found.length === 0) {
    return [formatDiagnostic('S2-SELFTEST', `${g.id} did not fire on ${where}${await excludeHint(model, target.root)}${oxlintPluginHint(model, g)}`, 'fix the guardrail, its engine settings or the fixture so that the bad fixture is flagged')];
  }
  if (target.side === 'good' && found.length > 0) {
    const f = /** @type {FinalFinding} */ (found[0]);
    return [formatDiagnostic('S2-SELFTEST', `${g.id} fired on ${where} (${f.path}${f.line !== null ? `:${f.line}` : ''} ${f.subject})`, 'narrow the guardrail so that the good fixture stays clean, or fix the fixture')];
  }
  return [];
}

/**
 * Every planned guardrail of kind engine on its bad fixture (it must fire) and its good fixture (it
 * must not), alone; all fixture trees of a check go through one checkMany when the check has one.
 * @param {Runtime} rt
 * @param {Plan} plan
 * @returns {Promise<string[]>} the failure lines
 */
async function selftest(rt, plan) {
  /** @type {Set<string>} */
  const lines = new Set();
  /** @type {Array<() => Promise<void>>} */
  const tasks = [];
  /**
   * @param {{ g: Guardrail, side: 'bad' | 'good', root: string }} t
   * @param {unknown} result
   * @param {string} name
   */
  const judge = async (t, result, name) => {
    for (const line of await judgeFixture(rt.model, { guardrail: t.g, side: t.side, root: t.root }, result, name)) lines.add(line);
  };
  for (const [name, group] of plan.groups) {
    const engines = group.filter((g) => g.kind === 'engine');
    if (engines.length === 0) continue;
    const check = /** @type {Check} */ (CHECKS[name]);
    const targets = engines.flatMap((g) => SIDES.map((side) => ({ g, side, root: join(rt.root, FIXTURES_DIR, g.id, side) })));
    /** @param {string} root */
    const filesOf = (root) => {
      /** @type {Promise<string[]> | null} */
      let cache = null;
      return () => (cache ??= fixtureFiles(root));
    };
    const many = check.checkMany;
    if (many) {
      tasks.push(async () => {
        const ctx = contextOf(rt, { root: rt.root, mode: 'fixture', guardrails: engines, files: filesOf(rt.root), base: null }, name);
        const results = await many.call(check, ctx, targets.map((t) => ({ root: t.root, guardrails: [t.g], files: filesOf(t.root) })));
        if (!Array.isArray(results) || results.length !== targets.length) throw engineFailed(`the check ${name} returned ${Array.isArray(results) ? results.length : 'no list of'} results for ${targets.length} fixture trees`);
        /** @type {ToolError | null} */
        let first = null;
        for (const [i, t] of targets.entries()) {
          try {
            await judge(t, results[i], name);
          } catch (err) {
            if (!(err instanceof ToolError)) throw err;
            first ??= err;
            lines.add(err.line);
          }
        }
        if (first) throw first;
      });
      continue;
    }
    for (const t of targets) {
      tasks.push(async () => {
        const ctx = contextOf(rt, { root: t.root, mode: 'fixture', guardrails: [t.g], files: filesOf(t.root), base: null }, name);
        await judge(t, await check.check(ctx), name);
      });
    }
  }
  await settle(tasks, rt.concurrency, (err) => { lines.add(err.line); });
  return sorted(lines);
}

/**
 * @typedef {object} Outcome
 * @property {string} name
 * @property {Guardrail[]} guardrails
 * @property {FinalFinding[]} findings
 * @property {string[]} unknown
 * @property {string} version
 */

/**
 * Every group of the plan runs its check once on the tree; all start together. The check of the
 * registries gets the results of the prepare commands that ran before.
 * @param {Runtime} rt
 * @param {Plan} plan
 * @param {string | null} base
 * @param {CheckContext['prepared']} prepared
 * @returns {Promise<{ outcomes: Outcome[], failed: Set<string>, lines: string[] }>}
 */
async function runChecks(rt, plan, base, prepared) {
  /** @type {Promise<string[]> | null} */
  let listed = null;
  const files = () => (listed ??= gitStep(() => listFiles(rt.root), 'listing the files of the tree', rt.notice, rt.root));
  const groups = [...plan.groups];
  const settled = await Promise.allSettled(groups.map(async ([name, guardrails]) => {
    const check = /** @type {Check} */ (CHECKS[name]);
    const ctx = contextOf(rt, { root: rt.root, mode: 'tree', guardrails, files, base }, name);
    if (name === 'registries' && prepared) ctx.prepared = prepared;
    return outcomeOf(name, guardrails, await check.check(ctx));
  }));
  /** @type {Outcome[]} */
  const outcomes = [];
  /** @type {Set<string>} */
  const failed = new Set();
  /** @type {Set<string>} */
  const lines = new Set();
  /** @type {{ error: unknown } | null} */
  let fatal = null;
  for (const [i, s] of settled.entries()) {
    if (s.status === 'fulfilled') {
      outcomes.push(s.value);
      for (const id of s.value.unknown) {
        lines.add(formatDiagnostic('S2-ENGINE-FAILED', `guardrail ${id} could not be judged by the check ${s.value.name} in this run`, 'see the notice of the check, fix the cause and run again'));
      }
      continue;
    }
    if (!(s.reason instanceof ToolError)) {
      fatal ??= { error: s.reason };
      continue;
    }
    lines.add(s.reason.line);
    for (const g of /** @type {[string, Guardrail[]]} */ (groups[i])[1]) failed.add(g.id);
  }
  if (fatal) throw fatal.error;
  return { outcomes, failed, lines: sorted(lines) };
}

/**
 * @param {readonly string[]} diff the paths whose state changed
 * @param {ReadonlySet<string>} starters the checks that started a program
 * @returns {string}
 */
function wroteLine(diff, starters) {
  const changed = diff.filter((p) => p !== '\0status');
  const shown = changed.length > 0 ? changed : ['(git status)'];
  const names = [...starters].sort(compareStrings);
  const who = names.length > 0 ? `; the checks that started a program: ${names.join(', ')}` : '';
  return formatDiagnostic(
    'S2-WROTE',
    `${shown[0]} was changed in the checkout during check (${shown.length} path(s): ${shown.slice(0, 5).join(', ')})${who}`,
    'restore the paths (git diff, git checkout -- <path>), and make the generators and tools of the checks write only into their output directory or ignored paths',
  );
}

/**
 * @param {unknown} only
 * @returns {string[]}
 */
function reportOnly(only) {
  return Array.isArray(only) ? only.filter((g) => typeof g === 'string') : [];
}

/**
 * The report. Its diagnostics are already shown without the roots of the run; the versions of the
 * engines are shown so here. No text of a finding is changed.
 * @param {{ head: string | null, base: string | null, digest: string, mode: 'all' | 'only', only: string[], planned: Guardrail[], unknown: Iterable<string>, today: string, classification: Classification, versions: Record<string, string>, diagnostics: string[], exitCode: 0 | 1 | 2, show: (text: string) => string }} r
 * @returns {Record<string, unknown>}
 */
function reportOf(r) {
  /** @type {Record<string, string>} */
  const versions = {};
  for (const [name, version] of Object.entries(r.versions)) versions[name] = r.show(version);
  return buildReport({
    command: 'check',
    version: VERSION,
    head_sha: r.head,
    base_sha: r.base,
    model_digest: r.digest,
    plan: { mode: r.mode, only: r.only },
    planned: r.planned.map((g) => ({ id: g.id, state: g.state })),
    unknown: [...r.unknown],
    today: r.today,
    classification: r.classification,
    engine_versions: versions,
    diagnostics: r.diagnostics,
    policy: null,
    exit_code: r.exitCode,
  });
}

/**
 * @param {0 | 1 | 2} exitCode
 * @param {{ diagnostics: number, planned: number, classification: Classification }} counts
 * @returns {string}
 */
function closingLine(exitCode, { diagnostics, planned, classification }) {
  if (exitCode === 2) return `square2: cannot give a verdict (${diagnostics} problem(s))`;
  if (exitCode === 1) return `square2: failed (${classification.findings.filter((f) => f.class === 'new').length} new, ${classification.stale.length} stale)`;
  return `square2: ok (${planned} guardrails, ${classification.findings.length} findings, all baselined, excepted or advisory)`;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function checkedConcurrency(value) {
  if (value === undefined) return Math.max(1, availableParallelism());
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new ToolError('S2-USAGE', `the concurrency ${String(value)} is no whole number of 1 or more`, 'give a whole number of 1 or more');
  return value;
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
      if (err instanceof ClockError) throw new ToolError('S2-USAGE', err.message, 'set SQUARE2_TODAY to a date YYYY-MM-DD or leave it unset');
      throw err;
    }
  }
  if (!isIsoDate(value)) throw new ToolError('S2-USAGE', `today ${JSON.stringify(value)} is no date YYYY-MM-DD`, 'give the date as YYYY-MM-DD');
  return value;
}

/**
 * @typedef {object} SelftestOptions
 * @property {string} root
 * @property {readonly string[] | null} [only]
 * @property {string} [today]
 * @property {Run} [run]
 * @property {number} [concurrency]
 * @property {(line: string) => void} [notice]
 * @property {(name: string, pkg: string) => string[]} [resolveBin] for tests: how an engine finds a Node tool
 */

/**
 * @typedef {object} SelftestRun
 * @property {0 | 2} exitCode
 * @property {string[]} stdout
 * @property {string[]} stderr
 * @property {Model | null} model
 */

/**
 * The one pipeline of check and selftest. In mode selftest it stops after the self-test and the
 * second snapshot. An interrupt guard (base/process.mjs) holds while it runs: on SIGINT, SIGTERM or
 * SIGHUP the programs it started are stopped, the cleanups of the checks run and the process ends
 * by the signal.
 * @param {CheckOptions} options
 * @param {'check' | 'selftest'} command
 * @returns {Promise<CheckRun>}
 */
async function pipeline(options, command) {
  const guard = onInterrupt(() => {});
  try {
    return await pipelineRun(options, command, guard);
  } finally {
    guard();
  }
}

/**
 * The work of `pipeline`, under its interrupt guard: after a signal it starts no further phase
 * (prepare, self-test, RUN) and waits for the end of the process.
 * @param {CheckOptions} options
 * @param {'check' | 'selftest'} command
 * @param {import('../base/process.mjs').InterruptGuard} guard
 * @returns {Promise<CheckRun>}
 */
async function pipelineRun(options, command, guard) {
  /** @returns {Promise<void>} */
  const halted = async () => {
    if (guard.signal !== null) await new Promise(() => {});
  };
  const root = resolve(options.root);
  const today = checkedToday(options.today);
  const concurrency = checkedConcurrency(options.concurrency);
  const inner = options.run ?? processRun;
  const only = options.only ?? null;
  const mode = only === null ? 'all' : 'only';
  /** @type {string[][]} */
  const notes = [];
  /** @param {readonly string[]} lines */
  const group = (lines) => {
    const escaped = lines.map((l) => escapeLine(String(l)));
    notes.push(escaped);
    for (const one of escaped) options.notice?.(one);
  };
  const labels = options.paths ?? [];
  const notice = noticeSink((/** @type {string} */ line) => group([line]), { group, labels });
  const pairs = rootLabels([root], labels);
  /** @param {string} text @returns {string} the text without the root of the run and the paths that the caller labels */
  const show = (text) => withoutPaths(text, pairs);
  /** @param {Iterable<string>} lines @returns {string[]} */
  const shownSorted = (lines) => sorted([...lines].map(show));
  const head = await headCommit(root);

  /** @type {Model | null} */
  let model = null;
  /** @type {string[]} */
  let diagnostics;
  try {
    model = await loadModel(root, { today, notice });
    diagnostics = model.diagnostics;
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    diagnostics = [err.line];
  }
  /**
   * The result of a run that ends before its checks finished: every planned guardrail is unknown.
   * @param {string[]} lines
   * @param {{ planned?: Guardrail[], base?: string | null }} [more]
   * @returns {CheckRun}
   */
  const stop = (lines, more = {}) => {
    const problems = shownSorted(lines);
    const planned = more.planned ?? [];
    const report = reportOf({
      head,
      base: more.base ?? null,
      digest: model ? model.digest : modelDigest({ policy: null, guardrails: [], architecture: null }),
      mode,
      only: reportOnly(only),
      planned,
      unknown: planned.map((g) => g.id),
      today,
      classification: EMPTY,
      versions: {},
      diagnostics: problems,
      exitCode: 2,
      show,
    });
    return { exitCode: 2, stdout: problems, stderr: [...noticeOrder(notes), closingLine(2, { diagnostics: problems.length, planned: 0, classification: EMPTY })], report, model };
  };
  if (model === null || diagnostics.length > 0) return stop(diagnostics);
  const loaded = model;

  /** @type {Plan} */
  let plan;
  try {
    plan = makePlan(loaded, { only });
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    return stop([err.line]);
  }

  /** @type {string | null} */
  let base = null;
  if (command === 'check' && plan.guardrails.some((g) => g.id === RESERVED_ID)) {
    try {
      base = await chooseBase(root, options.base, loaded.policy.branch, notice);
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      return stop([err.line], { planned: plan.guardrails });
    }
  }

  /** @type {Map<string, string>} */
  let before;
  try {
    before = await gitStep(() => statusSnapshot(root), 'taking the status of the tree', notice, root);
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    return stop([err.line], { planned: plan.guardrails, base });
  }

  const bounded = boundedRun(withEnv(inner, loaded.policy.env), concurrency);
  /** @type {Set<string>} */
  const starters = new Set();
  /** @type {Map<string, Run>} */
  const runners = new Map();
  /** @param {string} name @returns {Run} */
  const runFor = (name) => {
    let r = runners.get(name);
    if (!r) {
      r = (argv, opts) => {
        starters.add(name);
        return bounded(argv, opts);
      };
      runners.set(name, r);
    }
    return r;
  };
  /** @type {Runtime} */
  const rt = { root, model: loaded, concurrency, runFor, notice, resolveBin: options.resolveBin };

  /** @type {string[]} */
  const problems = [];
  /** @type {Outcome[]} */
  let outcomes = [];
  /** @type {Set<string>} */
  let failed = new Set();
  let ran = false;
  try {
    const preparing = options.prepare === 'plan'
      ? plan.guardrails.some((g) => g.id === REGISTRY_ID)
      : loaded.guardrails.some((g) => g.id === REGISTRY_ID && (g.state === 'observe' || g.state === 'enforce'));
    await halted();
    const prepared = preparing ? await prepareRegistries({ root, model: loaded, run: runFor('registries') }) : undefined;
    const stopped = preparedProblem(prepared, loaded, notice, command);
    if (stopped) problems.push(stopped.line);
    await halted();
    const failedSelftest = stopped ? [] : await selftest(rt, plan);
    problems.push(...failedSelftest);
    ran = command === 'check' && !stopped && failedSelftest.length === 0;
    await halted();
    if (ran) {
      const result = await runChecks(rt, plan, base, prepared);
      outcomes = result.outcomes;
      failed = result.failed;
      problems.push(...result.lines);
    }
  } finally {
    bounded.close();
    await bounded.idle();
  }

  try {
    const after = await gitStep(() => statusSnapshot(root), 'taking the status of the tree', notice, root);
    const changed = snapshotDiff(before, after);
    if (changed.length > 0) problems.push(wroteLine(changed, starters));
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    problems.push(err.line);
  }

  if (command === 'selftest') {
    const lines = shownSorted(problems);
    const exitCode = lines.length > 0 ? 2 : 0;
    const engines = plan.guardrails.filter((g) => g.kind === 'engine').length;
    const closing = exitCode === 2 ? closingLine(2, { diagnostics: lines.length, planned: 0, classification: EMPTY }) : `square2: selftest ok (${engines} engine guardrails fired on their bad fixtures and not on their good ones)`;
    return { exitCode, stdout: lines, stderr: [...noticeOrder(notes), closing], report: {}, model: loaded };
  }

  const unknown = new Set([...outcomes.flatMap((o) => o.unknown), ...failed]);
  if (!ran) for (const g of plan.guardrails) unknown.add(g.id);
  /** @type {Record<string, string>} */
  const versions = {};
  for (const o of [...outcomes].sort((a, b) => compareStrings(a.name, b.name))) versions[o.name] = o.version;
  const judged = plan.guardrails.map((g) => g.id).filter((id) => ran && !unknown.has(id));

  /** @type {Classification} */
  let classification = EMPTY;
  if (ran) {
    try {
      classification = classify({
        findings: outcomes.flatMap((o) => o.findings),
        guardrails: loaded.guardrails,
        baseline: loaded.evidence.baseline,
        exceptions: loaded.evidence.exceptions,
        today,
        planned: plan.guardrails.map((g) => g.id),
        judged,
        complete: plan.mode === 'all',
      });
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      problems.push(err.line);
    }
  }
  for (const x of classification.expired) notice(`notice: exception ${x.id} of ${x.guardrail} expired on ${x.expires_at}, so it covers nothing`);

  const lines = shownSorted(problems);
  const exitCode = decide({ diagnostics: lines, unknown, classification });
  const out = outputLines(classification);
  const report = reportOf({ head, base, digest: loaded.digest, mode: plan.mode, only: plan.only, planned: plan.guardrails, unknown, today, classification, versions, diagnostics: lines, exitCode, show });
  return {
    exitCode,
    stdout: ordered([...lines, ...out.stdout]),
    stderr: [...noticeOrder(notes, out.stderr), closingLine(exitCode, { diagnostics: lines.length, planned: plan.guardrails.length, classification })],
    report,
    model: loaded,
  };
}

/**
 * LOAD, PLAN, RUN, CLASSIFY and REPORT for one work tree. When the model has ARCH-REGISTRY in
 * observe or enforce (whatever `only` selects), the prepare commands of the registries run first, one after the other; the first that fails or is
 * stopped by its time limit ends the run with S2-TOOL (exit 2). Then the self-test runs
 * every planned engine guardrail on its fixtures, then the checks; a status snapshot before the prepare commands and one
 * after the last program guard the tree. Every list of lines is sorted, so the result does not
 * depend on the order in which checks end, on the order of files or guardrails, or on the
 * concurrency. Nothing is written into the tree.
 * @param {CheckOptions} options
 * @returns {Promise<CheckRun>}
 */
export async function runCheck(options) {
  return pipeline(options, 'check');
}

/**
 * LOAD, PLAN, the first snapshot, the prepare commands of the registries (when the model has
 * ARCH-REGISTRY in observe or enforce), the self-test of every planned engine guardrail and the
 * second snapshot. Exit 0 when every fixture pair behaves; exit 2 with the self-test lines, the
 * line of a failed prepare command, the model diagnostics or a write into the tree. The work tree itself is not checked.
 * @param {SelftestOptions} options
 * @returns {Promise<SelftestRun>}
 */
export async function runSelftest(options) {
  const { exitCode, stdout, stderr, model } = await pipeline({ ...options, base: null }, 'selftest');
  return { exitCode: exitCode === 2 ? 2 : 0, stdout, stderr, model };
}
