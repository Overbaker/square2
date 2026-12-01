import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareStrings } from '../base/canonical-json.mjs';
import { ClockError, today as clockToday } from '../base/clock.mjs';
import { ToolError, escapeLine, formatDiagnostic, formatFinding } from '../base/diagnostics.mjs';
import { GitError, listFiles, runGit } from '../base/git.mjs';
import { resolveCommit } from '../base/git/diff.mjs';
import { globProblem } from '../base/glob.mjs';
import { pathLabels, withoutPaths as withoutMachinePaths } from '../base/notices.mjs';
import { isOsError, run as processRun } from '../base/process.mjs';
import { VERSION } from '../base/version.mjs';
import { writeEnforcementBlock } from '../checks/builtin/sync.mjs';
import { generateRegistries } from '../checks/builtin/registries.mjs';
import { generateJourneys } from '../checks/builtin/journeys.mjs';
import { runJudge, withoutPaths } from '../judge/index.mjs';
import { baselineText, grow, shrink } from '../kernel/classify.mjs';
import { explain, explainGuardrail } from '../kernel/explain.mjs';
import { impactLines, resultLine, runSelected, selectJourneys } from '../kernel/impact.mjs';
import { buildReport, githubAnnotations, markdownSummary, serializeReport } from '../kernel/report.mjs';
import { archiveReports, cacheReport } from '../kernel/reports.mjs';
import { runCheck, runSelftest } from '../kernel/run.mjs';
import { recall, recallLines } from '../learn/ledger.mjs';
import { ReplayError, replay } from '../learn/replay.mjs';
import { splitByExpiry } from '../model/evidence.mjs';
import { MODEL_FILES, formatModelFile, loadModel, modelDigest } from '../model/load.mjs';
import { BUDGET_OPTIONS, PUBLISH_GATE_OPTIONS, budgetCommand, publishGateCommand } from './publish-cmd.mjs';
import { REVIEW_OPTIONS, contextPaths, reviewCommand } from './review-cmd.mjs';
import { vendor, verifyVendor } from './vendor.mjs';

export const USAGE = `square² (方方) ${VERSION}

Usage: square2 <command> [options]

Commands:
  check [--only <ids>] [--base <rev>] [--report <path>] [--format github] [--cache-report]
                         the self-test, then every guardrail in observe and enforce on the work tree
                         (exit 0 pass, 1 a new finding or a stale baseline entry, 2 no verdict);
                         --report writes the report; --cache-report keeps the report of a clean HEAD
                         under the git directory for archive
  judge --base <rev> [--head <rev>] [--report <path>]
                         compare the model, the evidence and the protected files of the base with the
                         result of merging the head into it, as git objects (exit 1: a change that the
                         base has not approved)
  selftest [--only <ids>]
                         every planned engine guardrail fires on its bad fixture and not on its good one
  generate               run every registry generator in the checkout, then write the enforcement block
  explain <path> [--json]
                         what the model says about a path
  explain --guardrail <id> [--json]
                         the state, law, proof and fix of one guardrail
  impact [--base <rev>] [--files <path>...] [--explain] [--json] [--run hermetic]
                         the journeys that the changes affect; --run runs their commands
                         (exit 1 when one fails)
  journeys --out <dir> [--catalog <path>]
                         write the journey index and the catalogue (default journeys.json) below <dir>
  ledger [--check] [--print-recall]
                         validate the defect ledger and its evidence (exit 1 on a finding);
                         --print-recall prints the recall of each layer
  replay (--guardrail <id> | --candidate <file> --fixtures <dir>) (--commit <sha> | --since <days>) [--out <file>]
                         run one guardrail on a commit and its first parent in a temporary worktree
  baseline show          the baseline counts of each guardrail
  baseline shrink        lower or drop the baseline entries that the tree no longer has
  baseline grow --approval <id>
                         add every new finding, citing a record of .square2/approvals.json
  exceptions lint        name the exceptions that have expired (exit 1)
  archive --sha <sha> --to <dir> <report>...
                         publish the complete reports of one commit into a directory, each written whole
                         (exit 1: one line for each report left out)
  get <key>              print one top-level scalar of .square2/policy.json (exit 1 when unset)
  vendor --from <path|git-url> --ref <rev>
                         copy the tool into the vendored_path of .square2/policy.json and write
                         .square2/lock.json
  review prepare [--branch <name>] [--out <dir>] [--pr <n> --base <sha> --head <sha> | --from <sha> --to <sha>] [--repo <owner/name>]
                         read the state issue and write the review context directory (default square2-review);
                         the settings come from .square2/review.json
  review run [--context <dir>] [--out <dir>] [--model <deployment>] [--fallback-model <deployment>] [--allow-same-family]
                         analysis step: codex in a read-only copy of the tree (no GitHub credentials)
  review validate [--context <dir>] [--analysis <dir>] [--out <path>] [--allow-same-family]
                         validate the model output (exit 1: review-error, nothing to publish)
  review publish [--context <dir>] [--analysis <dir>] [--allow-same-family] [--branch <name>] [--test [--nonce <id>]] [--repo <owner/name>]
                         freshness check, publish finding issues, advance the state issue
  review guard-env       exit 1 if GITHUB_TOKEN, GH_TOKEN or ACTIONS_RUNTIME_TOKEN is set
  budget [--repo <owner/name>]
                         month-to-date minutes of the square² workflows; warns on the state issue
  publish-gate [--report <path>] [--branch <name>] [--test [--nonce <id>]] [--repo <owner/name>]
                         publish the findings of class new of the report of check (default
                         square2-report.json, the whole plan only) as issues (configured branch only,
                         unless --test)

Options of every command:
  --root <dir>           repository root (default: the git top level of the current directory)
  --help                 show this help

<ids> is a comma-separated list of guardrail id globs, for example 'S2-DEP-*,ARCH-UNIT'.
An option value follows the option as the next argument or after =, as in --base=<rev>.
A value is never empty and never starts with a dash.
An unknown option, an argument too many, an option without its value and -- are [S2-USAGE], exit 2.
`;

/**
 * The process boundary: everything the command line needs from outside. A test may give `run` and
 * `resolveBin`; the command line itself has no option for them.
 * @typedef {object} CliIO
 * @property {string} cwd
 * @property {Record<string, string | undefined>} env
 * @property {(text: string) => void} stdout
 * @property {(text: string) => void} stderr
 * @property {Date} [now]
 * @property {string} [toolRoot] the directory of the running copy of the tool (default: this file's ../..)
 * @property {import('../base/process.mjs').Run} [run] the process runner of the checks
 * @property {(name: string, pkg: string) => string[]} [resolveBin] how an engine finds a Node tool
 * @property {typeof fetch} [fetch] GitHub REST transport of the review commands
 * @property {any} [gitOps]
 * @property {any} [review]
 * @property {any} [replay]
 */

/**
 * @typedef {object} Spec
 * @property {readonly string[]} [valued] options that take one value
 * @property {readonly string[]} [multi] options that take one or more values
 * @property {readonly string[]} [flags] options without a value
 * @property {readonly string[]} [required]
 * @property {[number, number]} [positionals] the least and the most positional arguments
 */

/** @type {Readonly<Record<string, Spec>>} */
const COMMANDS = Object.freeze({
  check: { valued: ['--only', '--base', '--report', '--format'], flags: ['--cache-report'] },
  judge: { valued: ['--base', '--head', '--report'], required: ['--base'] },
  selftest: { valued: ['--only'] },
  generate: {},
  explain: { valued: ['--guardrail'], flags: ['--json'], positionals: [0, 1] },
  impact: { valued: ['--base', '--run'], multi: ['--files'], flags: ['--explain', '--json'] },
  journeys: { valued: ['--out', '--catalog'], required: ['--out'] },
  ledger: { flags: ['--check', '--print-recall'] },
  replay: { valued: ['--guardrail', '--candidate', '--fixtures', '--commit', '--since', '--out'] },
  'baseline show': {},
  'baseline shrink': {},
  'baseline grow': { valued: ['--approval'], required: ['--approval'] },
  'exceptions lint': {},
  archive: { valued: ['--sha', '--to'], required: ['--sha', '--to'], positionals: [1, Infinity] },
  get: { positionals: [1, 1] },
  vendor: { valued: ['--from', '--ref'], required: ['--from', '--ref'] },
  'review prepare': rowOf(REVIEW_OPTIONS.prepare),
  'review run': rowOf(REVIEW_OPTIONS.run),
  'review validate': rowOf(REVIEW_OPTIONS.validate),
  'review publish': rowOf(REVIEW_OPTIONS.publish),
  'review guard-env': rowOf(REVIEW_OPTIONS['guard-env']),
  budget: rowOf(BUDGET_OPTIONS),
  'publish-gate': rowOf(PUBLISH_GATE_OPTIONS),
});

/**
 * The row of a command whose module names its options: every option takes one value or is a flag.
 * @param {import('./publish-cmd.mjs').OptionTypes} options
 * @returns {Spec}
 */
function rowOf(options) {
  const names = Object.keys(options);
  return {
    valued: names.filter((n) => options[n]?.type === 'string').map((n) => `--${n}`),
    flags: names.filter((n) => options[n]?.type === 'boolean').map((n) => `--${n}`),
  };
}

/** Commands with a second word. */
const SUBCOMMANDS = Object.freeze({ baseline: ['show', 'shrink', 'grow'], exceptions: ['lint'], review: ['prepare', 'run', 'validate', 'publish', 'guard-env'] });

/** Commands with a second word that are a command of the table by their first word: help may follow that word. */
const GROUP_COMMANDS = Object.freeze(['review']);

/** Commands that run without the tamper check of a vendored copy: they work on no repository. */
const UNCHECKED = Object.freeze(['vendor', 'judge', 'review run', 'review guard-env']);

/** Commands whose standard output is data for another program: their diagnostics go to standard error. */
const DATA_COMMANDS = Object.freeze(['get', 'replay', 'judge']);

/**
 * @param {readonly string[]} argv
 * @param {{ command: string, flags: Set<string> } | null} parsed null when the arguments could not be read
 * @returns {boolean} whether standard output holds data only: get, replay, judge, or a command
 * that takes --json with --json (when the arguments could not be read: an argument after the
 * command that is --json or starts with --json=)
 */
export function dataOnStdout(argv, parsed) {
  if (parsed !== null) return DATA_COMMANDS.includes(parsed.command) || parsed.flags.has('--json');
  let i = 0;
  while (i < argv.length && argv[i] !== '--' && /** @type {string} */ (argv[i]).startsWith('-')) i += argv[i] === '--root' ? 2 : 1;
  const command = argv[i] ?? '';
  if (DATA_COMMANDS.includes(command)) return true;
  const spec = Object.hasOwn(COMMANDS, command) ? /** @type {Spec} */ (COMMANDS[/** @type {keyof typeof COMMANDS} */ (command)]) : null;
  return spec !== null && (spec.flags ?? []).includes('--json') && argv.slice(i + 1).some((a) => a === '--json' || a.startsWith('--json='));
}

/** Commands and options of 0.1 that are gone, with what to use. */
const GONE = Object.freeze({
  'check-policy': 'check-policy is gone in 0.2: run square2 judge --base <rev>',
  config: 'config is gone in 0.2: run square2 get <key>',
  '--rev': '--rev is gone in 0.2: check the work tree of that commit instead',
});

const USAGE_INSTEAD = 'run square2 --help';
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * @param {string} text
 * @returns {boolean} whether the text can be the value of an option: not empty, and no dash in front
 */
function isValue(text) {
  return text !== '' && !text.startsWith('-');
}

/**
 * @param {string} message
 * @param {string} [instead]
 * @returns {ToolError}
 */
function usage(message, instead = USAGE_INSTEAD) {
  return new ToolError('S2-USAGE', message, instead);
}

/**
 * @typedef {object} Parsed
 * @property {string} command the command, with its second word for baseline and exceptions
 * @property {Map<string, string>} values
 * @property {Map<string, string[]>} lists
 * @property {Set<string>} flags
 * @property {string[]} positionals
 * @property {string | null} root
 */

/**
 * Read the arguments strictly: the options of the command, `--root` and `--help`; every value
 * after its option or after `=`. An unknown option, an option given twice, an option without its
 * value, a value for an option that takes none, a missing required option, too many or too few
 * arguments and `--` are S2-USAGE.
 * @param {readonly string[]} argv
 * @returns {Parsed | 'help'}
 */
export function parseArguments(argv) {
  /** @type {string | null} */
  let command = null;
  /** @type {Spec | null} */
  let spec = null;
  /** @type {string | null} */
  let root = null;
  let help = false;
  /** @type {Map<string, string>} */
  const values = new Map();
  /** @type {Map<string, string[]>} */
  const lists = new Map();
  /** @type {Set<string>} */
  const flags = new Set();
  /** @type {string[]} */
  const positionals = [];
  /** @type {ToolError | null} */
  let problem = null;
  let badCommand = false;
  let helpEarly = false;
  const fail = (/** @type {ToolError} */ e) => { problem ??= e; };
  for (let i = 0; i < argv.length; i++) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--') {
      fail(usage(`${command ?? 'square2'} takes no argument after --`, 'pass the options of the command without --'));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      if (command === null) helpEarly = true;
      else help = true;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      const takeValue = () => {
        if (inline !== undefined) return isValue(inline) ? inline : undefined;
        const next = argv[i + 1];
        if (next === undefined) return undefined;
        i++;
        return isValue(next) ? next : undefined;
      };
      if (name === '--root') {
        const v = takeValue();
        if (v === undefined) fail(usage('--root needs a value'));
        else if (root !== null) fail(usage('--root is given twice'));
        else root = v;
        continue;
      }
      if (Object.hasOwn(GONE, name)) {
        fail(usage(/** @type {string} */ (GONE[/** @type {keyof typeof GONE} */ (name)])));
        if (inline === undefined && argv[i + 1] !== undefined && !argv[i + 1]?.startsWith('-')) i++;
        continue;
      }
      if (spec === null) {
        fail(usage(`unknown option ${name}${command === null ? ' before the command' : ''}`));
        continue;
      }
      if (spec.valued?.includes(name)) {
        const v = takeValue();
        if (v === undefined) fail(usage(`${name} needs a value`));
        else if (values.has(name)) fail(usage(`${name} is given twice`));
        else values.set(name, v);
        continue;
      }
      if (spec.multi?.includes(name)) {
        const list = lists.get(name) ?? [];
        if (inline !== undefined) {
          if (!isValue(inline)) fail(usage(`${name} needs a value`));
          else list.push(inline);
        } else {
          const start = list.length;
          while (argv[i + 1] !== undefined && isValue(/** @type {string} */ (argv[i + 1]))) list.push(/** @type {string} */ (argv[++i]));
          const next = argv[i + 1];
          if (next === '' || (list.length === start && next !== undefined)) i++;
          if (list.length === start || next === '') fail(usage(`${name} needs a value`));
        }
        lists.set(name, list);
        continue;
      }
      if (spec.flags?.includes(name)) {
        if (inline !== undefined) fail(usage(`${name} takes no value`));
        else if (flags.has(name)) fail(usage(`${name} is given twice`));
        else flags.add(name);
        continue;
      }
      fail(usage(`unknown option ${name} for ${command}`));
      continue;
    }
    if (command === null) {
      if (Object.hasOwn(GONE, arg)) {
        fail(usage(/** @type {string} */ (GONE[/** @type {keyof typeof GONE} */ (arg)])));
        badCommand = true;
        command = arg;
        spec = {};
        continue;
      }
      if (Object.hasOwn(SUBCOMMANDS, arg)) {
        const subs = SUBCOMMANDS[/** @type {keyof typeof SUBCOMMANDS} */ (arg)];
        const sub = argv[i + 1];
        if ((sub === '--help' || sub === '-h') && GROUP_COMMANDS.includes(arg)) {
          i++;
          help = true;
          command = arg;
          spec = {};
          continue;
        }
        if (sub === undefined || !subs.includes(sub)) {
          const named = sub !== undefined && !sub.startsWith('-') ? sub : undefined;
          fail(usage(`${arg} needs one of ${subs.join(', ')}${named === undefined ? '' : `, not ${JSON.stringify(named)}`}`));
          badCommand = true;
          command = arg;
          spec = {};
          if (named !== undefined) i++;
          continue;
        }
        i++;
        command = `${arg} ${sub}`;
        spec = /** @type {Spec} */ (COMMANDS[command]);
        continue;
      }
      if (!Object.hasOwn(COMMANDS, arg)) {
        fail(usage(`unknown command ${JSON.stringify(arg)}`));
        badCommand = true;
        command = arg;
        spec = {};
        continue;
      }
      command = arg;
      spec = /** @type {Spec} */ (COMMANDS[arg]);
      continue;
    }
    if (arg === '') fail(usage(`${command} takes no empty argument`, 'name the argument, or leave it out'));
    positionals.push(arg);
  }
  if (command === null || spec === null) {
    if (argv.length === 1 && helpEarly) return 'help';
    throw problem ?? usage('square2 needs a command', USAGE_INSTEAD);
  }
  if (helpEarly) throw problem ?? usage(`${argv.find((a) => a === '--help' || a === '-h')} goes alone or after the command`, USAGE_INSTEAD);
  if (help && !badCommand) return 'help';
  if (problem) throw problem;
  const [least, most] = spec.positionals ?? [0, 0];
  if (positionals.length > most) throw usage(`${command} takes ${most === 0 ? 'no argument' : `at most ${most} argument(s)`}, not ${JSON.stringify(positionals[most])}`);
  if (positionals.length < least) throw usage(`${command} needs ${least === 1 ? 'an argument' : `${least} arguments`}`);
  for (const name of spec.required ?? []) {
    if (!values.has(name)) throw usage(`${command} needs ${name} <value>`);
  }
  return { command, values, lists, flags, positionals, root };
}

/**
 * @param {string} p
 * @returns {string}
 */
function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Write a file whole: a temporary file beside it, then a rename. An error of the operating system
 * is S2-TOOL naming the path as the caller gave it.
 * @param {string} path absolute
 * @param {string} text
 * @param {string} shown
 */
function writeWhole(path, text, shown) {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot write ${display(shown)} (${/** @type {any} */ (err).code})`, 'name a file in an existing directory that you can write');
  }
}

/**
 * @param {string} given a path from the command line
 * @returns {string} how a line shows it: as given when it is relative, else its last name only
 */
function display(given) {
  return isAbsolute(given) ? basename(given) : given;
}

/**
 * @param {string | undefined} text
 * @returns {string[] | null} the id globs of --only, or null without the option
 */
function onlyOf(text) {
  if (text === undefined) return null;
  const globs = text.split(',').map((g) => g.trim());
  if (globs.some((g) => g === '')) throw usage(`--only ${JSON.stringify(text)} holds an empty id glob`, 'pass a comma-separated list of guardrail id globs, for example S2-DEP-*');
  for (const g of globs) {
    const problem = globProblem(g);
    if (problem !== null) throw usage(`--only: the id glob ${JSON.stringify(g)} ${problem}`, 'pass a comma-separated list of guardrail id globs, for example S2-DEP-*');
  }
  return globs;
}

/**
 * A path given on the command line, relative to the current directory, as a path of the repository.
 * @param {string} cwd
 * @param {string} root
 * @param {string} given
 * @returns {string}
 */
function repoPath(cwd, root, given) {
  const abs = resolve(cwd, given);
  for (const base of new Set([root, real(root)])) {
    for (const candidate of new Set([abs, real(abs)])) {
      const rel = relative(base, candidate).split('\\').join('/');
      if (rel === '') return '.';
      if (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) return rel;
    }
  }
  throw usage(`the path ${JSON.stringify(display(given))} lies outside the repository`, 'name a path inside the repository');
}

/**
 * @param {Record<string, any>} report
 * @returns {Pick<import('../kernel/classify.mjs').Classification, 'findings' | 'stale'>}
 */
function classificationOf(report) {
  return { findings: Array.isArray(report.findings) ? report.findings : [], stale: Array.isArray(report.stale) ? report.stale : [] };
}

/** @type {import('../kernel/classify.mjs').Classification} */
const EMPTY = Object.freeze({ findings: [], stale: [], expired: [] });

/**
 * @typedef {object} Context
 * @property {CliIO} io
 * @property {Parsed} args
 * @property {string} root
 * @property {string} toolRoot
 * @property {(lines: Iterable<string>) => void} out
 * @property {(lines: Iterable<string>) => void} err
 * @property {() => string} today
 * @property {boolean} inWorkTree whether git found a work tree at the root
 */

/**
 * @param {readonly string[]} argv the arguments after `square2`
 * @param {CliIO} io
 * @returns {Promise<0 | 1 | 2>}
 */
export async function main(argv, io) {
  /** @param {Iterable<string>} lines */
  const out = (lines) => { for (const l of lines) io.stdout(`${l}\n`); };
  /** @param {Iterable<string>} lines */
  const err = (lines) => { for (const l of lines) io.stderr(`${l}\n`); };
  /** @type {Parsed | null} */
  let parsed = null;
  /** @type {string[]} */
  const roots = [io.cwd];
  /** @param {Iterable<string>} lines */
  const diagnostics = (lines) => (dataOnStdout(argv, parsed) ? err(lines) : out(lines));
  try {
    const args = parseArguments(argv);
    if (args === 'help') {
      io.stdout(USAGE);
      return 0;
    }
    parsed = args;
    if (args.command === 'check') checkArguments(args);
    if (args.root !== null && !isDirectory(resolve(io.cwd, args.root))) {
      throw usage(`the path of --root ${JSON.stringify(display(args.root))} is no directory`, 'name the directory of the repository with --root, or leave the option out');
    }
    const top = await workTreeTop(args.root !== null ? resolve(io.cwd, args.root) : io.cwd, NO_REPOSITORY.includes(args.command));
    const root = real(args.root !== null ? resolve(io.cwd, args.root) : top ?? io.cwd);
    refuseModelTargets(io.cwd, root, args);
    const toolRoot = io.toolRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    roots.push(root, toolRoot);
    const today = () => {
      try {
        return clockToday({ env: io.env, now: io.now });
      } catch (e) {
        if (e instanceof ClockError) throw usage(e.message, 'unset SQUARE2_TODAY or set it to YYYY-MM-DD');
        throw e;
      }
    };
    /** @type {Context} */
    const ctx = { io, args, root, toolRoot, out, err, today, inWorkTree: top !== null };
    if (!UNCHECKED.includes(args.command)) {
      const tamper = verifyVendor({ root, dir: join(root, '.square2') }, toolRoot);
      if (tamper.status === 'tampered') {
        diagnostics([tamper.line]);
        if (args.command === 'check') {
          try {
            await failureReport(ctx, [tamper.line]);
          } catch (e) {
            if (!(e instanceof ToolError)) throw e;
            diagnostics([e.line]);
          }
        }
        return 2;
      }
    }
    return await COMMAND_RUNS[/** @type {keyof typeof COMMAND_RUNS} */ (args.command)](ctx);
  } catch (e) {
    if (e instanceof ReplayError || e instanceof Lines) {
      diagnostics(e.lines.length > 0 ? e.lines : [e.line]);
      return 2;
    }
    if (e instanceof ToolError) {
      diagnostics([e.line]);
      return 2;
    }
    if (e instanceof GitError) {
      diagnostics([formatDiagnostic('S2-TOOL', `git failed: ${withoutPaths(String(e.message).split('\n')[0] ?? '', roots)}`, 'run square2 inside a git repository with a working git')]);
      return 2;
    }
    diagnostics([internalErrorLine(e, roots)]);
    err([e instanceof Error && e.stack ? e.stack : String(e)]);
    return 2;
  }
}

/**
 * The one line of an error of the tool's own code: the first line of its message, with every
 * absolute path replaced.
 * @param {unknown} e
 * @param {readonly string[]} roots the directories shown as `<root>`
 * @returns {string}
 */
export function internalErrorLine(e, roots) {
  const message = e instanceof Error ? e.message : String(e);
  return `[S2-TOOL] internal error: ${escapeLine(withoutPaths(message.split('\n')[0] ?? '', roots))}`;
}

/**
 * @param {Context} c
 * @returns {Promise<import('../model/load.mjs').Model>} the model of the work tree; a diagnostic is printed and thrown as exit 2
 */
async function modelOf(c) {
  const model = await loadModel(c.root, { today: c.today(), notice: noticeOf(c) });
  if (model.diagnostics.length > 0) throw new Lines(model.diagnostics);
  return model;
}

/**
 * @param {Context} c
 * @returns {(line: string) => void} a notice that goes to standard error, escaped
 */
function noticeOf(c) {
  return (line) => c.err([escapeLine(String(line))]);
}

/** Lines that end a command with exit 2, already formatted. */
class Lines extends ToolError {
  /** @param {string[]} lines */
  constructor(lines) {
    super('S2-MODEL', lines[0] ?? 'the model is not valid', 'fix the model');
    this.lines = lines;
  }
}

/**
 * Print the lines of a kernel run.
 * @param {Context} c
 * @param {{ stdout: string[], stderr: string[] }} r
 */
function print(c, r) {
  c.out(r.stdout);
  c.err(r.stderr);
}

/**
 * @param {Context} c
 * @param {string} given
 * @returns {string} absolute
 */
function target(c, given) {
  return resolve(c.io.cwd, given);
}

/**
 * The commit that --base names; S2-HISTORY when it names none.
 * @param {Context} c
 * @param {string} base
 */
async function requireBase(c, base) {
  /** @type {string | null} */
  let sha;
  try {
    sha = await resolveCommit(c.root, base);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    sha = null;
  }
  if (sha === null) throw new ToolError('S2-HISTORY', `the base ${JSON.stringify(base)} does not name a commit of this repository`, 'fetch the base commit with its history (git fetch --unshallow) or name another one with --base <rev>');
}

/**
 * The arguments of check that its options alone can show to be wrong, checked before anything is
 * written.
 * @param {Parsed} args
 */
function checkArguments(args) {
  const format = args.values.get('--format');
  if (format !== undefined && format !== 'github') throw usage(`--format ${JSON.stringify(format)} is not known`, 'pass --format github, or leave the option out');
  onlyOf(args.values.get('--only'));
}

/**
 * @param {string} path
 * @returns {boolean} whether the path is a directory (a link to one counts)
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch (e) {
    if (!isOsError(e)) throw e;
    return false;
  }
}

/** The most links that the place of a written path may lead through. */
const MAX_LINKS = 16;

/**
 * The place where a write to the path would land: every part from the top is looked at, and every
 * link on the way is followed, also one whose target does not exist yet; from the first part that
 * does not exist the rest is taken as given. Null when the path leads through more than MAX_LINKS
 * links (a loop of links does).
 * @param {string} path absolute
 * @returns {string | null}
 */
function realPlace(path) {
  const top = resolve(path).split(sep)[0] + sep;
  let parts = resolve(path).split(sep).filter((p) => p !== '');
  let at = top;
  let links = 0;
  while (parts.length > 0) {
    const name = /** @type {string} */ (parts.shift());
    if (name === '.') continue;
    if (name === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    /** @type {import('node:fs').Stats} */
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      if (!isOsError(e)) throw e;
      return join(next, ...parts);
    }
    if (st.isSymbolicLink()) {
      if (++links > MAX_LINKS) return null;
      const target = readlinkSync(next);
      if (isAbsolute(target)) at = resolve(target).split(sep)[0] + sep;
      parts = [...target.split(/[\\/]/).filter((p) => p !== ''), ...parts];
      continue;
    }
    at = next;
  }
  return at;
}

/**
 * @param {string} dir
 * @param {string} path
 * @returns {boolean} whether path is dir or lies below it
 */
function inside(dir, path) {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The places that a command writes, as the command line names them: `--report` of check and
 * judge, `--out` of replay, and for review prepare, run and validate every place they write,
 * given or default (the output directory, the context directory that run writes its prompts into,
 * the default file of validate inside the context directory).
 * @param {Parsed} args
 * @returns {Array<{ label: string, given: string, path: string }>} `path` relative to the current directory
 */
function writtenPlaces(args) {
  const v = args.values;
  /** @type {Array<{ label: string, given: string, path: string }>} */
  const out = [];
  /** @param {string} option @param {string} fallback @param {(given: string) => string} [place] */
  const add = (option, fallback, place = (g) => g) => {
    const given = v.get(option);
    out.push({ label: given === undefined ? `the default of ${option}` : option, given: given ?? fallback, path: place(given ?? fallback) });
  };
  if (args.command === 'check' || args.command === 'judge') {
    const report = v.get('--report');
    if (report !== undefined) out.push({ label: '--report', given: report, path: report });
  } else if (args.command === 'replay') {
    const file = v.get('--out');
    if (file !== undefined) out.push({ label: '--out', given: file, path: file });
  } else if (args.command === 'review prepare') {
    add('--out', 'square2-review', (g) => contextPaths(g).dir);
    add('--out', 'square2-review', (g) => contextPaths(g).file);
  } else if (args.command === 'review run') {
    add('--out', 'square2-analysis');
    add('--context', 'square2-review', (g) => contextPaths(g).dir);
  } else if (args.command === 'review validate') {
    const file = v.get('--out');
    if (file !== undefined) out.push({ label: '--out', given: file, path: file });
    else add('--context', 'square2-review', (g) => join(contextPaths(g).dir, 'review.json'));
  }
  return out;
}

/**
 * No place that a command writes (writtenPlaces) lies inside `.square2` or the vendored
 * directory, except that `--out` of replay may name a file below `.square2/replay/`. A place is
 * compared by its real place.
 * @param {string} cwd
 * @param {string} root
 * @param {Parsed} args
 */
function refuseModelTargets(cwd, root, args) {
  const places = writtenPlaces(args);
  if (places.length === 0) return;
  const realRoot = real(root);
  const model = realPlace(join(realRoot, '.square2')) ?? join(realRoot, '.square2');
  /** @type {string[]} */
  const closed = [model];
  try {
    const policy = JSON.parse(readFileSync(join(model, 'policy.json'), 'utf8'));
    if (policy && typeof policy.vendored_path === 'string' && policy.vendored_path !== '') closed.push(realPlace(join(realRoot, policy.vendored_path)) ?? join(realRoot, policy.vendored_path));
  } catch (e) {
    if (!isOsError(e) && !(e instanceof SyntaxError)) throw e;
  }
  const replayDir = join(model, 'replay');
  const replaying = args.command === 'replay';
  for (const p of places) {
    const place = realPlace(resolve(cwd, p.path));
    if (place === null) throw usage(`${p.label} ${JSON.stringify(display(p.given))} leads through more than ${MAX_LINKS} links or a loop of links`, 'name a place without such links');
    const allowed = replaying && inside(replayDir, place) && place !== replayDir;
    if (!allowed && closed.some((dir) => inside(dir, place))) {
      throw usage(`${p.label} ${JSON.stringify(display(p.given))} names a place inside .square2 or the vendored copy of the tool`, replaying ? 'write the replay report below .square2/replay/ or outside the repository model' : p.label.endsWith('--report') ? 'write the report outside .square2 and the vendored copy' : 'write it outside .square2 and the vendored copy');
    }
  }
}

/** Commands that work on no repository: they run also where git cannot run. */
const NO_REPOSITORY = Object.freeze(['review run', 'review guard-env']);

/**
 * The top level of the work tree that holds `dir`, or null when git says that there is none. A
 * git that cannot be started or that a signal ended is S2-TOOL, or null with `gitOptional`.
 * @param {string} dir
 * @param {boolean} [gitOptional]
 * @returns {Promise<string | null>}
 */
async function workTreeTop(dir, gitOptional = false) {
  /** @type {{ code: number, stdout: string }} */
  let r;
  try {
    r = await runGit(dir, ['rev-parse', '--show-toplevel']);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (gitOptional) return null;
    throw new ToolError('S2-TOOL', 'git cannot run, so the repository cannot be found', 'install git and put it on PATH, then run again');
  }
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * With --report, write the report of a check that ends before the pipeline ran: exit 2 with these
 * diagnostic lines, nothing planned.
 * @param {Context} c
 * @param {string[]} lines
 */
async function failureReport(c, lines) {
  const path = c.args.values.get('--report');
  if (path === undefined) return;
  const today = c.today();
  const only = onlyOf(c.args.values.get('--only'));
  /** @type {string | null} */
  let head = null;
  try {
    head = await resolveCommit(c.root, 'HEAD');
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
  }
  let digest = modelDigest({ policy: null, guardrails: [], architecture: null });
  try {
    const model = await loadModel(c.root, { today, notice: noticeOf(c) });
    if (model.diagnostics.length === 0) digest = model.digest;
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
  }
  const report = buildReport({
    command: 'check',
    version: VERSION,
    head_sha: head,
    base_sha: null,
    model_digest: digest,
    plan: { mode: only === null ? 'all' : 'only', only: only ?? [] },
    planned: [],
    unknown: [],
    today,
    classification: EMPTY,
    engine_versions: {},
    diagnostics: lines,
    policy: null,
    exit_code: 2,
  });
  writeWhole(target(c, path), serializeReport(report), path);
}

/** @type {Readonly<Record<string, (c: Context) => Promise<0 | 1 | 2>>>} */
const COMMAND_RUNS = Object.freeze({
  async check(c) {
    const v = c.args.values;
    const format = v.get('--format');
    const only = onlyOf(v.get('--only'));
    const base = v.get('--base') ?? null;
    if (base !== null) {
      try {
        await requireBase(c, base);
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        c.out([e.line]);
        try {
          await failureReport(c, [e.line]);
        } catch (f) {
          if (!(f instanceof ToolError)) throw f;
          c.out([f.line]);
        }
        return 2;
      }
    }
    const reportPath = v.get('--report');
    const r = await runCheck({ root: c.root, only, base, today: c.today(), run: c.io.run, resolveBin: c.io.resolveBin });
    c.out(r.stdout);
    c.err(r.stderr.slice(0, -1));
    const refused = Array.isArray(r.report.diagnostics) && r.report.diagnostics.some((l) => String(l).startsWith('[S2-USAGE]'));
    if (reportPath !== undefined && !refused) writeWhole(target(c, reportPath), serializeReport(r.report), reportPath);
    if (format === 'github') {
      const report = /** @type {Record<string, any>} */ (r.report);
      c.out(githubAnnotations(/** @type {any} */ (classificationOf(report))));
      const summary = c.io.env.GITHUB_STEP_SUMMARY;
      if (summary) {
        try {
          appendFileSync(summary, markdownSummary({ exitCode: r.exitCode, stats: report.guardrails ?? {}, lines: r.stdout }));
        } catch (e) {
          if (!isOsError(e)) throw e;
          c.err([`notice: the step summary cannot be written (${/** @type {any} */ (e).code})`]);
        }
      }
    }
    if (c.args.flags.has('--cache-report')) {
      try {
        const file = await cacheReport(c.root, r.report);
        c.err([file === null
          ? 'notice: report not cached: only the finished check of a clean HEAD with the whole plan is kept'
          : `notice: report cached for ${String(r.report.head_sha).slice(0, 12)}`]);
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        c.err([`notice: ${withoutMachinePaths(e.line.split(`${c.root}/`).join(''), pathLabels([c.root]))}`]);
      }
    }
    c.err(r.stderr.slice(-1));
    return r.exitCode;
  },

  async judge(c) {
    const v = c.args.values;
    const reportPath = v.get('--report');
    const today = c.today();
    const head = v.get('--head');
    const r = await runJudge({ root: c.root, base: /** @type {string} */ (v.get('--base')), ...(head !== undefined ? { head } : {}), today, toolRoot: c.toolRoot });
    if (reportPath !== undefined) {
      const report = buildReport({
        command: 'judge',
        version: VERSION,
        head_sha: r.headSha,
        base_sha: r.baseSha,
        model_digest: r.modelDigest,
        plan: { mode: 'all', only: [] },
        planned: [],
        unknown: [],
        today: r.today ?? today,
        classification: EMPTY,
        engine_versions: {},
        diagnostics: r.diagnostics,
        policy: r.policy,
        exit_code: r.exitCode,
      });
      writeWhole(target(c, reportPath), serializeReport(report), reportPath);
    }
    c.io.stdout(r.stdout);
    c.io.stderr(r.stderr);
    return r.exitCode;
  },

  async selftest(c) {
    const r = await runSelftest({ root: c.root, only: onlyOf(c.args.values.get('--only')), today: c.today(), run: c.io.run, resolveBin: c.io.resolveBin });
    print(c, r);
    return r.exitCode;
  },

  async generate(c) {
    const first = await modelOf(c);
    const run = c.io.run ?? processRun;
    const g = await generateRegistries({ root: c.root, model: first, run, notice: (line) => c.err([escapeLine(String(line))]) });
    c.out(g.status);
    if (g.problems.length > 0) {
      c.out(g.problems);
      return 1;
    }
    const model = await modelOf(c);
    const block = await writeEnforcementBlock({ root: c.root, model, files: await listFiles(c.root), notice: noticeOf(c) });
    if (block.problems.length > 0) {
      c.out(block.problems);
      return 1;
    }
    const file = typeof model.policy.enforcement_file === 'string' ? model.policy.enforcement_file : 'the enforcement file';
    c.err([block.changed ? `square2 generate: wrote the enforcement block of ${file}` : 'square2 generate: the enforcement block is up to date']);
    return 0;
  },

  async explain(c) {
    const id = c.args.values.get('--guardrail');
    const path = c.args.positionals[0];
    if ((id === undefined) === (path === undefined)) throw usage('explain needs a path or --guardrail <id>, not both');
    const model = await modelOf(c);
    const r = id !== undefined ? explainGuardrail(model, id) : explain(model, repoPath(c.io.cwd, c.root, /** @type {string} */ (path)));
    c.out(c.args.flags.has('--json') ? [JSON.stringify(r.explanation)] : r.lines);
    return 0;
  },

  async impact(c) {
    const v = c.args.values;
    const kind = v.get('--run');
    const json = c.args.flags.has('--json');
    if (kind !== undefined && json) throw usage('impact prints the selection as JSON or runs it, not both', 'drop --json or --run');
    const base = v.get('--base') ?? null;
    if (c.inWorkTree) {
      try {
        await modelOf(c);
      } catch (e) {
        if (!(e instanceof ToolError) || e instanceof Lines || e.code !== 'S2-HISTORY') throw e;
      }
    }
    const given = c.args.lists.get('--files');
    const files = given === undefined ? null : given.map((f) => repoPath(c.io.cwd, c.root, f));
    /** @param {string} line */
    const notice = (line) => c.err([line]);
    const run = c.io.run ?? processRun;
    const selection = await selectJourneys({ root: c.root, base, files, run, today: c.today(), notice });
    c.out(impactLines(selection, { explain: c.args.flags.has('--explain'), json }));
    if (kind === undefined) return 0;
    const ran = await runSelected(selection, { kind, run, notice });
    c.out(ran.results.map(resultLine));
    return ran.failed ? 1 : 0;
  },

  async journeys(c) {
    const model = await modelOf(c);
    const out = target(c, /** @type {string} */ (c.args.values.get('--out')));
    const catalog = c.args.values.get('--catalog') ?? 'journeys.json';
    const written = generateJourneys({ root: c.root, model, files: await listFiles(c.root) }, catalog, out);
    c.err([`square2 journeys: ${written.length} journey(s) written`]);
    return 0;
  },

  async ledger(c) {
    const model = await modelOf(c);
    const r = await recall(c.root, model, noticeOf(c));
    c.out(r.findings.map((f) => formatFinding({ guardrail: f.guardrail, path: f.path, line: f.line ?? null, message: f.message ?? f.subject, instead: f.instead ?? '' })));
    if (c.args.flags.has('--print-recall') || !c.args.flags.has('--check')) c.out(recallLines(r));
    c.err([r.valid ? 'square2 ledger: valid' : `square2 ledger: ${r.findings.length} finding(s)`]);
    return r.valid ? 0 : 1;
  },

  async replay(c) {
    const v = c.args.values;
    const since = v.get('--since');
    if (since !== undefined && !/^[0-9]+$/.test(since)) throw usage(`--since ${JSON.stringify(since)} is no whole number of days`, 'give --since a whole number of days');
    const guardrail = v.get('--guardrail');
    const candidate = v.get('--candidate');
    if ((guardrail === undefined) === (candidate === undefined)) throw usage('replay needs exactly one of --guardrail <id> and --candidate <file>');
    const outPath = v.get('--out');
    /** @type {import('../learn/replay.mjs').ReplayOptions} */
    const options = { root: c.root, today: c.today(), notice: (line) => c.err([line]) };
    if (guardrail !== undefined) options.guardrail = guardrail;
    if (candidate !== undefined) options.candidate = target(c, candidate);
    const fixtures = v.get('--fixtures');
    if (fixtures !== undefined) options.fixtures = target(c, fixtures);
    const commit = v.get('--commit');
    if (commit !== undefined) options.commit = commit;
    if (since !== undefined) options.since = Number(since);
    if (c.io.run) options.run = c.io.run;
    if (c.io.resolveBin) options.resolveBin = c.io.resolveBin;
    const r = await replay(options);
    for (const x of r.results) {
      const parent = x.report.parent.sha === null ? 'no parent' : `parent ${x.report.parent.sha.slice(0, 12)} ${x.report.parent.fires ? 'fires' : 'does not fire'}`;
      c.err([`replay ${r.guardrail} on ${x.report.commit.sha.slice(0, 12)}: ${x.report.commit.fires ? 'fires' : 'does not fire'}, ${parent}${x.newly ? ', fires newly' : ''}`, ...x.findings.map((f) => `  ${f}`)]);
    }
    const text = commit !== undefined ? /** @type {import('../learn/replay.mjs').ReplayResult} */ (r.results[0]).text : formatModelFile(r.results.map((x) => x.report));
    if (outPath !== undefined) {
      writeWhole(target(c, outPath), text, outPath);
      c.err([`replay report written to ${display(outPath)}`]);
    } else {
      c.io.stdout(text);
    }
    return 0;
  },

  async 'baseline show'(c) {
    const model = await modelOf(c);
    /** @type {Map<string, number>} */
    const counts = new Map();
    let total = 0;
    for (const e of model.evidence.baseline.entries) {
      counts.set(e.guardrail, (counts.get(e.guardrail) ?? 0) + e.count);
      total += e.count;
    }
    c.out([...[...counts].sort((a, b) => compareStrings(a[0], b[0])).map(([id, n]) => `${id} ${n}`), `total ${total}`]);
    return 0;
  },

  async 'baseline shrink'(c) {
    return baselineWrite(c, 'shrink');
  },

  async 'baseline grow'(c) {
    return baselineWrite(c, 'grow');
  },

  async 'exceptions lint'(c) {
    const model = await modelOf(c);
    const { live, expired } = splitByExpiry(model.evidence.exceptions, c.today());
    const lines = [...expired]
      .sort((a, b) => compareStrings(a.id, b.id))
      .map((x) => formatDiagnostic('S2-EXCEPTION-EXPIRED', `exception ${x.id} of ${x.guardrail} expired on ${x.expires_at}, so it covers nothing`, `remove it from ${MODEL_FILES.exceptions}, or fix the findings it covered`));
    if (lines.length > 0) {
      c.out(lines);
      return 1;
    }
    c.out([`exceptions: ${live.length} valid, none expired`]);
    return 0;
  },

  async archive(c) {
    const sha = /** @type {string} */ (c.args.values.get('--sha'));
    if (!SHA.test(sha)) throw usage(`--sha ${JSON.stringify(sha)} is no full commit id`, 'pass the full commit id of 40 or 64 hex digits');
    const to = /** @type {string} */ (c.args.values.get('--to'));
    /** @type {Array<[string, string]>} */
    const shownAs = [[target(c, to), display(to)]];
    const files = c.args.positionals.map((f) => {
      const abs = target(c, f);
      shownAs.push([abs, display(f)]);
      return abs;
    });
    shownAs.sort((a, b) => b[0].length - a[0].length);
    const lines = archiveReports(files, target(c, to), sha).map((line) => {
      let l = line;
      for (const [abs, given] of shownAs) l = l.split(abs).join(given);
      return escapeLine(l);
    });
    c.err(lines.map((l) => `square2 archive: ${l}`));
    return lines.length > 0 ? 1 : 0;
  },

  async get(c) {
    const key = /** @type {string} */ (c.args.positionals[0]);
    try {
      lstatSync(join(c.root, MODEL_FILES.policy));
    } catch (e) {
      if (!isOsError(e)) throw e;
      throw new ToolError('S2-MODEL', `${MODEL_FILES.policy} cannot be read (${e.code})`, 'run square2 at the top level of a repository with a model');
    }
    const policy = /** @type {Record<string, unknown>} */ ((await modelOf(c)).policy);
    const value = Object.hasOwn(policy, key) ? policy[key] : undefined;
    if (value === undefined || value === null) return 1;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw usage(`the policy key ${JSON.stringify(key)} is no scalar`, 'name a key whose value is a text, a number or a truth value');
    c.out([escapeLine(String(value))]);
    return 0;
  },

  async vendor(c) {
    const r = await vendor({ root: c.root, cwd: c.io.cwd, from: /** @type {string} */ (c.args.values.get('--from')), ref: /** @type {string} */ (c.args.values.get('--ref')) });
    c.out(r.lines);
    c.err(r.notices);
    return 0;
  },

  async 'review prepare'(c) {
    return reviewCommand('prepare', await invocation(c, true));
  },

  async 'review run'(c) {
    return reviewCommand('run', await invocation(c, false));
  },

  async 'review validate'(c) {
    return reviewCommand('validate', await invocation(c, true));
  },

  async 'review publish'(c) {
    return reviewCommand('publish', await invocation(c, true));
  },

  async 'review guard-env'(c) {
    return reviewCommand('guard-env', await invocation(c, false));
  },

  async 'publish-gate'(c) {
    return publishGateCommand(await invocation(c, true));
  },

  async budget(c) {
    return budgetCommand(await invocation(c, true));
  },
});

/**
 * What a command of the review, `publish-gate` and `budget` get: the values of their options (a
 * flag is true) and, with `withModel`, the model of the work tree, whose diagnostics end the
 * command with exit 2 before it does anything else.
 * @param {Context} c
 * @param {boolean} withModel
 * @returns {Promise<import('./publish-cmd.mjs').Invocation>}
 */
async function invocation(c, withModel) {
  /** @type {Record<string, string | boolean>} */
  const values = {};
  for (const [name, value] of c.args.values) values[name.slice(2)] = value;
  for (const name of c.args.flags) values[name.slice(2)] = true;
  return { values, io: /** @type {import('./publish-cmd.mjs').Io} */ (c.io), root: c.root, model: withModel ? await modelOf(c) : null, today: c.today };
}

/**
 * `baseline shrink` and `baseline grow`: run the whole check, then write `.square2/baseline.json`
 * whole. A check that cannot give a verdict writes nothing; so does grow without an approval.
 * @param {Context} c
 * @param {'shrink' | 'grow'} mode
 * @returns {Promise<0 | 1 | 2>}
 */
async function baselineWrite(c, mode) {
  const model = await modelOf(c);
  const approval = c.args.values.get('--approval');
  const approvals = model.evidence.approvals;
  if (mode === 'grow' && !approvals.some((a) => a.id === approval)) {
    throw usage(`${MODEL_FILES.approvals} has no record ${JSON.stringify(approval)}, so the baseline cannot grow`, `add the approval to ${MODEL_FILES.approvals} on the base branch first, then run baseline grow --approval <id>`);
  }
  const r = await runCheck({ root: c.root, today: c.today(), run: c.io.run, resolveBin: c.io.resolveBin });
  if (r.exitCode === 2) {
    c.err(r.stderr.slice(0, -1));
    c.out([...r.stdout, formatDiagnostic('S2-USAGE', `baseline ${mode} refused while check cannot give a verdict`, 'fix the problems above until square2 check gives exit 0 or 1')]);
    return 2;
  }
  const before = model.evidence.baseline;
  const classification = /** @type {any} */ (classificationOf(r.report));
  /** @type {import('../kernel/classify.mjs').Baseline} */
  let next;
  if (mode === 'shrink') {
    next = shrink(before, classification);
  } else {
    const grown = grow(before, classification, { approval, approvals });
    if (grown.problem !== null) throw usage(grown.problem);
    next = grown.baseline;
  }
  const size = (/** @type {import('../kernel/classify.mjs').Baseline} */ b) => b.entries.reduce((n, e) => n + e.count, 0);
  writeWhole(join(c.root, MODEL_FILES.baseline), baselineText(next), MODEL_FILES.baseline);
  c.out([`baseline: ${size(before)} -> ${size(next)} entries${mode === 'grow' ? ` (approval ${escapeLine(String(approval))})` : ''}`]);
  return 0;
}
