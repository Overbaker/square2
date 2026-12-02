import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { formatFinding, ToolError } from '../../base/diagnostics.mjs';
import { convertedLineEnds, executable, GitError, isRegularFile, listIndex, quotedPathspec, shortStatus } from '../../base/git.mjs';
import { globCanMatchBelow, globExamples, matchAny } from '../../base/glob.mjs';
import { onInterrupt, withEnv } from '../../base/process.mjs';
import { generationOrder } from '../../model/architecture.mjs';
import { trackedProblem } from '../../model/proof.mjs';
import { NOTICE_WIDTH, PRINTED_NOTHING, gitFailure, noticeGroup, noticeLines } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').CheckContext} CheckContext */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../base/process.mjs').Run} Run */
/** @typedef {import('../../model/architecture.mjs').Architecture} Architecture */
/** @typedef {import('../../model/architecture.mjs').Registry} Registry */
/** @typedef {import('../../model/load.mjs').Model} Model */
/** @typedef {Map<string, import('../../base/git.mjs').IndexEntry>} Index */

export const REGISTRY_ID = 'ARCH-REGISTRY';

const MANIFEST = '.square2/architecture.json';

/** The time limit of a generator whose registry sets none, in seconds. */
export const DEFAULT_TIMEOUT_S = 900;

const CHUNK = 1024 * 1024;

/**
 * @typedef {{ why: string, command: string, stderr: string[], timedOut: boolean, what: 'prepare command' | 'generator', timeoutS: number }} Failure
 * @typedef {{ stopped: { id: string, command: string, failure: Failure } | null }} Prepared
 *   the prepare phase that check and selftest run first: null when every prepare command exited 0,
 *   else the registry whose command failed or was stopped by its time limit, with the command as
 *   the model writes it (`{root}` not expanded, so no path of the checkout reaches a line); the
 *   phase ended there
 * @typedef {{ x: boolean, hash: string } | 'other'} Print
 */

/** @param {string} arg */
function quote(arg) {
  return /^(?:[a-zA-Z0-9_./:=+-]|\{out\}|\{root\})+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

/**
 * @param {readonly string[]} argv
 * @returns {string} the command as the model writes it, quoted for a shell
 */
function modelCommand(argv) {
  return argv.map(quote).join(' ');
}

/**
 * @param {string} arg
 * @param {string} root
 * @param {string} out
 * @returns {string} the argument with `{out}` and `{root}` replaced in one pass
 */
function expandArgument(arg, root, out) {
  return arg.replace(/\{out\}|\{root\}/g, (m) => (m === '{out}' ? out : root));
}

/**
 * @param {string} message
 * @param {string} instead
 * @returns {ToolError}
 */
function toolError(message, instead) {
  return new ToolError('S2-TOOL', message, instead);
}

/**
 * @param {unknown} err
 * @returns {string | null} the code of an error of the operating system (a numeric errno and a text code), or null
 */
function systemCode(err) {
  const e = /** @type {any} */ (err);
  return e !== null && typeof e === 'object' && typeof e.errno === 'number' && typeof e.code === 'string' ? e.code : null;
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {(line: string) => void} notice gets the lines that a failed git command printed
 * @param {string} root
 * @returns {Promise<T>} the result; a failing git command becomes S2-TOOL
 */
async function viaGit(promise, notice, root) {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof GitError) throw gitFailure(err, 'the registries were read', 'make git work in this repository (git status must succeed), then run again', notice, [root]);
    throw err;
  }
}

/**
 * @param {readonly Registry[]} registries
 * @returns {Registry[]}
 */
function orderOf(registries) {
  try {
    return generationOrder(registries);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'registries form a cycle through "after"') throw err;
    throw new ToolError('S2-MODEL', `${MANIFEST}: registries form a cycle through "after"`, `remove one "after" entry of the cycle in ${MANIFEST}`);
  }
}

/** The most characters of one line of a program that a notice carries. */
export const NOTICE_LINE_LIMIT = NOTICE_WIDTH;

/**
 * The notice lines of a command of a registry: those of its standard error, else of its standard
 * output; the output directory is shown as `<out>`.
 * @param {{ stdout?: string, stderr?: string }} result
 * @param {string} root
 * @param {string} out
 * @returns {string[]}
 */
function outputLines(result, root, out) {
  const labels = /** @type {[string, string][]} */ (out === root ? [] : [[out, '<out>']]);
  const errors = noticeLines(typeof result.stderr === 'string' ? result.stderr : '', [root], labels);
  const lines = errors.length > 0 ? errors : noticeLines(typeof result.stdout === 'string' ? result.stdout : '', [root], labels);
  return lines;
}

/**
 * Run one command with `{out}` and `{root}` replaced, in the tree.
 * @param {Run} run
 * @param {readonly string[]} argv
 * @param {{ root: string, out: string, timeoutS: number, what: 'prepare command' | 'generator' }} opts
 * @returns {Promise<Failure | null>}
 */
async function runCommand(run, argv, { root, out, timeoutS, what }) {
  const expanded = argv.map((a) => expandArgument(a, root, out));
  const command = modelCommand(argv);
  let result;
  try {
    result = await run(expanded, { cwd: root, timeoutMs: timeoutS * 1000 });
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { why: 'printed more than the output limit', command, stderr: [], timedOut: false, what, timeoutS };
    const code = systemCode(err);
    if (code === null) throw err;
    return { why: `cannot start (${code})`, command, stderr: [], timedOut: false, what, timeoutS };
  }
  if (result.timedOut !== true && result.code === 0) return null;
  const stderr = outputLines(result, root, out);
  if (result.timedOut === true) return { why: 'stopped at its time limit', command, stderr, timedOut: true, what, timeoutS };
  const why = result.code === null ? `stopped by ${result.signal ?? 'a signal'}` : `exited ${result.code}`;
  return { why, command, stderr, timedOut: false, what, timeoutS };
}

/**
 * The prepare command of a registry (when it has one), then its generator. With `prepared` the
 * prepare commands already ran, all with exit 0, so none is started.
 * @param {Run} run
 * @param {Registry} r
 * @param {string} root
 * @param {string} out
 * @param {Prepared} [prepared] the prepare phase that already ran
 * @returns {Promise<Failure | null>}
 */
async function runRegistry(run, r, root, out, prepared) {
  const timeoutS = r.generator.timeout_s ?? DEFAULT_TIMEOUT_S;
  const done = !prepared && r.prepare ? await runCommand(run, r.prepare, { root, out, timeoutS, what: 'prepare command' }) : null;
  if (done) return { ...done, why: `prepare failed: ${done.why}` };
  return runCommand(run, r.generator.argv, { root, out, timeoutS, what: 'generator' });
}

/**
 * The prepare commands of all registries, one after the other in generation order (the graph of
 * `after`, then the id), each in the checkout with `{root}` set to the root (the model refuses
 * `{out}` in a prepare command). One expanded command runs once. The phase ends at the first
 * command that fails or is stopped by its time limit: no later command starts. A model without
 * registries or with a cycle runs nothing: the check of the registries reports the cycle. Every
 * prepare command gets the variables that `policy.env` of the model names (the runner is wrapped here).
 * @param {{ root: string, model: Model, run: Run }} opts
 * @returns {Promise<Prepared>}
 */
export async function prepareRegistries({ root, model, run: given }) {
  const run = withEnv(given, model.policy.env);
  const registries = model.architecture?.registries ?? [];
  if (registries.length === 0) return { stopped: null };
  root = resolve(root);
  /** @type {Registry[]} */
  let order;
  try {
    order = orderOf(registries);
  } catch (err) {
    if (err instanceof ToolError) return { stopped: null };
    throw err;
  }
  /** @type {Set<string>} */
  const ran = new Set();
  for (const r of order) {
    if (!r.prepare) continue;
    const expanded = r.prepare.map((a) => expandArgument(a, root, root));
    const key = JSON.stringify(expanded);
    if (ran.has(key)) continue;
    const result = await runCommand(run, r.prepare, { root, out: root, timeoutS: r.generator.timeout_s ?? DEFAULT_TIMEOUT_S, what: 'prepare command' });
    if (result) return { stopped: { id: r.id, command: modelCommand(r.prepare), failure: result } };
    ran.add(key);
  }
  return { stopped: null };
}

/**
 * The problem of a prepare phase that ended at a command that failed or was stopped by its time
 * limit: its S2-TOOL error, after the notices of what the command printed (or the one notice that
 * it printed nothing); null when every command exited 0. The run ends there without a verdict,
 * because checks may read what the command builds.
 * @param {Prepared | undefined} prepared
 * @param {Model} model
 * @param {(line: string) => void} notice
 * @param {'check' | 'selftest'} command the command that ran the phase, which the fix names
 * @returns {ToolError | null}
 */
export function preparedProblem(prepared, model, notice, command) {
  const stopped = prepared?.stopped;
  if (!stopped) return null;
  const f = stopped.failure;
  commandNotices(notice, stopped.id, f);
  const what = f.timedOut ? `was stopped at its time limit of ${f.timeoutS} s` : `failed (${f.why})`;
  const instead = f.timedOut
    ? `make it finish within the limit, or raise generator.timeout_s of registry ${stopped.id} in ${MANIFEST}`
    : `make the prepare command of registry ${stopped.id} exit 0 in the checkout, then run ${command === 'check' ? checkCommand(model) : selftestCommand(model)} again`;
  return toolError(`registry ${stopped.id}: the prepare command ${what}: ${stopped.command}; checks may read its output, so the run ends without a verdict`, instead);
}

/**
 * The notices of a command of a registry: the lines it printed, or one notice that it printed nothing.
 * @param {(line: string) => void} notice
 * @param {string} id the registry
 * @param {Failure} f
 */
function commandNotices(notice, id, f) {
  noticeGroup(notice, (f.stderr.length > 0 ? f.stderr : [PRINTED_NOTHING]).map((l) => `registry ${id}: ${l}`));
}

/**
 * @param {Registry} r
 * @param {Failure} f
 * @returns {{ message: string, instead: string }}
 */
function timeLimitText(r, f) {
  return {
    message: `registry ${r.id}: the ${f.what} was stopped at its time limit of ${f.timeoutS} s: ${f.command}`,
    instead: `make it finish within the limit, or raise generator.timeout_s of registry ${r.id} in ${MANIFEST}`,
  };
}

/**
 * @param {string} abs
 * @returns {string} sha256 of the file, read in chunks
 */
function hashFile(abs) {
  const hash = createHash('sha256');
  const fd = openSync(abs, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let n;
    while ((n = readSync(fd, chunk, 0, CHUNK, null)) > 0) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Every entry below dir: hash and executable bit of each regular file, 'other' for a link or a
 * special file.
 * @param {string} dir
 * @param {string} id the registry whose directory it is
 * @returns {Map<string, Print>}
 */
function walk(dir, id) {
  /** @type {Map<string, Print>} */
  const out = new Map();
  /** @param {string} rel */
  const visit = (rel) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const child = rel === '' ? name : `${rel}/${name}`;
      const abs = join(dir, child);
      const st = lstatSync(abs);
      if (st.isDirectory()) visit(child);
      else if (st.isFile()) out.set(child, { x: executable(st.mode), hash: hashFile(abs) });
      else out.set(child, 'other');
    }
  };
  try {
    visit('');
  } catch (err) {
    const code = systemCode(err);
    if (code === null) throw err;
    throw toolError(`cannot read the output directory of registry ${id} (${code})`, `make the generator of registry ${id} leave readable directories and files in {out}`);
  }
  return out;
}

/**
 * @param {Print | undefined} a
 * @param {Print | undefined} b
 */
function samePrint(a, b) {
  if (a === undefined || b === undefined || a === 'other' || b === 'other') return a === b;
  return a.x === b.x && a.hash === b.hash;
}

/**
 * The one ownership rule: a path belongs to the registries whose output globs match it.
 * @param {readonly Registry[]} registries
 * @param {string} path
 * @returns {string[]} registry ids
 */
function owners(registries, path) {
  return registries.filter((r) => matchAny(path, r.outputs)).map((r) => r.id);
}

/**
 * @param {string} path a path a generator made
 * @returns {'name' | 'git' | null} 'name': no normalised repository path; 'git': below .git
 */
function pathProblem(path) {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/.test(path) || /^[A-Za-z]:/.test(path) || path.normalize('NFC') !== path || path.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'name';
  if (/** @type {string} */ (path.split('/')[0]).toLowerCase() === '.git') return 'git';
  return null;
}

/**
 * @param {Model} model
 * @returns {string}
 */
function generateCommand(model) {
  return String(model.policy.commands?.generate ?? 'square2 generate');
}

/**
 * @param {Model} model
 * @returns {string}
 */
function checkCommand(model) {
  return String(model.policy.commands?.check ?? 'square2 check');
}

/**
 * @param {Model} model
 * @returns {string} the check command of the policy with its last word `check` replaced by
 * `selftest`; `square2 selftest` when it does not end with that word
 */
function selftestCommand(model) {
  const check = checkCommand(model);
  return /(?:^|\s)check$/.test(check) ? `${check.slice(0, -'check'.length)}selftest` : 'square2 selftest';
}

/**
 * Every path that a generator created, changed or removed in its directory is a repository path
 * outside .git, belongs to its own outputs, and is a regular file.
 * @param {readonly Registry[]} registries
 * @param {Registry} r
 * @param {Map<string, Print>} before
 * @param {Map<string, Print>} after
 * @returns {{ findings: RawFinding[], bad: Set<string> }}
 */
function writeFindings(registries, r, before, after) {
  /** @type {RawFinding[]} */
  const out = [];
  /** @type {Set<string>} */
  const bad = new Set();
  for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const now = after.get(p);
    if (samePrint(before.get(p), now)) continue;
    const problem = pathProblem(p);
    if (problem) {
      bad.add(p);
      out.push(problem === 'git'
        ? { guardrail: REGISTRY_ID, path: MANIFEST, subject: `registry ${r.id} produced a path below .git`, message: `registry ${r.id} produced ${JSON.stringify(p)}, which lies below .git`, instead: `make the generator of registry ${r.id} write nothing below .git` }
        : { guardrail: REGISTRY_ID, path: MANIFEST, subject: `registry ${r.id} produced a name that is no repository path`, message: `registry ${r.id} produced ${JSON.stringify(p)}, which is no normalised repository path`, instead: `make the generator of registry ${r.id} write names in NFC without control characters, backslashes, drive prefixes and . or .. segments` });
      continue;
    }
    const claim = owners(registries, p);
    const other = claim.find((id) => id !== r.id);
    if (now === 'other') {
      out.push({ guardrail: REGISTRY_ID, path: p, subject: `registry ${r.id} emitted a link or special file`, message: `was emitted by the generator of registry ${r.id} as a link or special file`, instead: 'make the generator write regular files only' });
    } else if (!claim.includes(r.id)) {
      const verb = now === undefined ? 'removed' : 'written';
      out.push({
        guardrail: REGISTRY_ID,
        path: p,
        subject: other ? `registry ${r.id} ${now === undefined ? 'removed' : 'wrote'} an output of registry ${other}` : `registry ${r.id} ${now === undefined ? 'removed' : 'wrote'} a path outside its outputs`,
        message: `was ${verb} by the generator of registry ${r.id} outside its declared outputs${other ? `, as an output of registry ${other}` : ''}`,
        instead: other ? 'give every output exactly one generator' : `add a glob for it to the outputs of registry ${r.id} in ${MANIFEST}, or stop the generator writing it`,
      });
    } else if (other) {
      out.push({ guardrail: REGISTRY_ID, path: p, subject: `registry ${r.id} wrote a path that registry ${other} also claims`, message: `was written by the generator of registry ${r.id}, but the output globs of registries ${claim.join(', ')} each claim it`, instead: 'make the output globs of the registries disjoint' });
    }
  }
  return { findings: out, bad };
}

/**
 * @param {string} abs
 * @param {string} path the repository path of abs
 * @returns {import('node:fs').Stats | 'other' | null} the entry without following a link; 'other' when the path
 * cannot name a regular file (a loop of links, a name too long); null when nothing is there
 */
function entryAt(abs, path) {
  try {
    return lstatSync(abs);
  } catch (err) {
    const code = systemCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'ENAMETOOLONG') return 'other';
    if (code === null) throw err;
    throw toolError(`cannot look at ${path} (${code})`, 'make the work tree readable');
  }
}

/**
 * @param {string} abs
 * @param {string} path
 * @returns {string}
 */
function workTreeHash(abs, path) {
  try {
    return hashFile(abs);
  } catch (err) {
    const code = systemCode(err);
    if (code === null) throw err;
    throw toolError(`cannot read ${path} to compare it with a fresh generation (${code})`, 'make the file readable');
  }
}

/**
 * Compare what a registry produced with the work tree.
 * @param {{ root: string, r: Registry, produced: Map<string, { x: boolean, hash: string }>, index: Index, files: readonly string[], generate: string }} args
 * @returns {RawFinding[]}
 */
function compare({ root, r, produced, index, files, generate }) {
  /** @type {RawFinding[]} */
  const out = [];
  const listed = new Set(files);
  const regen = `run ${generate}`;
  const add = `${regen}, then git add -- `;
  for (const [p, print] of produced) {
    const abs = join(root, p);
    const st = entryAt(abs, p);
    if (!index.has(p)) {
      if (st === null) out.push({ guardrail: REGISTRY_ID, path: p, subject: `new output of registry ${r.id} is missing`, message: `is produced by registry ${r.id} but is missing from the work tree`, instead: `${add}${quotedPathspec(p)}` });
      else if (st === 'other' || !st.isFile() || !isRegularFile(abs, root)) out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} is no regular file`, message: `is produced by registry ${r.id}, but the work tree holds a link, a special file or a path below a link there`, instead: `remove it, then ${add}${quotedPathspec(p)}` });
      else if (!listed.has(p)) out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} is ignored by git`, message: `is produced by registry ${r.id}, but git ignores it`, instead: `stop ignoring it, then ${add}${quotedPathspec(p)}` });
      else out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} is not tracked`, message: `is produced by registry ${r.id} but is not tracked`, instead: `${add}${quotedPathspec(p)}` });
      continue;
    }
    if (st === null) {
      out.push({ guardrail: REGISTRY_ID, path: p, subject: `tracked output of registry ${r.id} is missing`, message: `is a tracked output of registry ${r.id} but is missing from the work tree`, instead: regen });
      continue;
    }
    if (st === 'other') {
      out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} is no tracked regular file`, message: `registry ${r.id} names ${p}, which is no regular file in the work tree`, instead: regen });
      continue;
    }
    const problem = trackedProblem(root, index, p);
    if (problem) out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} is no tracked regular file`, message: `registry ${r.id} ${problem}`, instead: regen });
    else if (workTreeHash(abs, p) !== print.hash) out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} differs from a fresh generation`, message: `differs from a fresh generation of registry ${r.id}`, instead: regen });
    else if (executable(st.mode) !== print.x) out.push({ guardrail: REGISTRY_ID, path: p, subject: `output of registry ${r.id} has a different executable bit`, message: `has a different executable bit from a fresh generation of registry ${r.id}`, instead: regen });
  }
  const stale = [...new Set([...index.keys(), ...files])].filter((f) => !produced.has(f) && matchAny(f, r.outputs)).sort();
  for (const p of stale) {
    if (index.has(p)) out.push({ guardrail: REGISTRY_ID, path: p, subject: `tracked output of registry ${r.id} is not produced`, message: `is a tracked output of registry ${r.id}, but a fresh generation does not produce it`, instead: `if it is obsolete, git rm -- ${quotedPathspec(p)} and ${regen} (or make the generator prune it); otherwise fix the generator of registry ${r.id}` });
    else out.push({ guardrail: REGISTRY_ID, path: p, subject: `untracked file under the outputs of registry ${r.id} is not produced`, message: `is an untracked file under the outputs of registry ${r.id}, but a fresh generation does not produce it`, instead: `remove ${p}, or fix the generator of registry ${r.id}; then ${regen}` });
  }
  for (const g of r.outputs) {
    if (![...produced.keys()].some((p) => matchAny(p, [g]))) out.push({ guardrail: REGISTRY_ID, path: MANIFEST, subject: `output glob ${g} of registry ${r.id} matches no produced file`, message: `registries/${r.id} output "${g}" matches no file of a fresh generation`, instead: `fix or remove the output glob, or fix the generator; then ${regen}` });
  }
  return out;
}

/**
 * @param {number} limit
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>} runs at most `limit` functions at the same time
 */
function limiter(limit) {
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];
  return async (fn) => {
    if (active >= limit) await new Promise((res) => { waiting.push(() => res(undefined)); });
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * @param {readonly Registry[]} registries
 * @param {Registry} r
 * @returns {Set<string>} the ids of every registry that r comes after, also through others
 */
function producersOf(registries, r) {
  const byId = new Map(registries.map((x) => [x.id, x]));
  /** @type {Set<string>} */
  const seen = new Set();
  const stack = [...(r.after ?? [])];
  while (stack.length > 0) {
    const id = /** @type {string} */ (stack.pop());
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.after ?? []));
  }
  return seen;
}

/**
 * @typedef {{ status: 'ok', produced: Map<string, { x: boolean, hash: string }>, seconds: number, writes: RawFinding[] }
 *   | { status: 'failed', failure: Failure, writes: RawFinding[] }
 *   | { status: 'clash', finding: RawFinding }
 *   | { status: 'skipped', blockedBy: string }} Outcome
 */

/**
 * @param {Registry} r
 * @param {string} doing what failed, with a repository path
 * @param {() => void} fn
 */
function guardedFs(r, doing, fn) {
  try {
    fn();
  } catch (err) {
    const code = systemCode(err);
    if (code === null) throw err;
    throw toolError(`registry ${r.id}: cannot ${doing} in its temporary output directory (${code})`, 'free space and permissions of the temporary directory, then run again');
  }
}

/**
 * The first place where the fresh files of two producers cannot lie in one directory: one makes a
 * file where another makes files below it.
 * @param {Array<{ id: string, p: string }>} sources
 * @returns {{ path: string, file: string, below: string } | null}
 */
function copyClash(sources) {
  /** @type {Map<string, string>} */
  const fileOf = new Map(sources.map((x) => [x.p, x.id]));
  /** @type {Array<{ path: string, file: string, below: string }>} */
  const clashes = [];
  for (const { id, p } of sources) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      const file = fileOf.get(d);
      if (file !== undefined) clashes.push({ path: d, file, below: id });
    }
  }
  clashes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.file < b.file ? -1 : a.file > b.file ? 1 : a.below < b.below ? -1 : a.below > b.below ? 1 : 0));
  return clashes[0] ?? null;
}

/**
 * Regenerate every registry into its own directory below `base`, as a dependency graph.
 * @param {CheckContext} ctx
 * @param {string} root
 * @param {Registry[]} order the registries in generation order
 * @param {string} base
 * @returns {Promise<Map<string, Outcome>>}
 */
async function regenerate(ctx, root, order, base) {
  const dirs = new Map(order.map((r, i) => [r.id, join(base, String(i))]));
  const limit = limiter(Math.max(1, availableParallelism()));
  /** @type {Map<string, Promise<Outcome>>} */
  const tasks = new Map();
  /** @param {Registry} r @returns {Promise<Outcome>} */
  const one = async (r) => {
    const deps = (r.after ?? []).filter((d) => tasks.has(d)).sort();
    const outcomes = await Promise.all(deps.map((d) => /** @type {Promise<Outcome>} */ (tasks.get(d))));
    const blocked = outcomes.findIndex((o) => o.status !== 'ok');
    if (blocked >= 0) {
      const o = /** @type {Outcome} */ (outcomes[blocked]);
      return { status: 'skipped', blockedBy: o.status === 'skipped' ? o.blockedBy : /** @type {string} */ (deps[blocked]) };
    }
    return limit(async () => {
      const dir = /** @type {string} */ (dirs.get(r.id));
      guardedFs(r, 'create its output directory', () => { mkdirSync(dir); });
      /** @type {Set<string>} */
      const copied = new Set();
      if (r.inputs === 'out') {
        const producers = producersOf(order, r);
        /** @type {Array<{ id: string, p: string, x: boolean }>} */
        const sources = [];
        for (const id of order.map((x) => x.id).filter((id) => producers.has(id))) {
          const done = /** @type {Outcome} */ (await tasks.get(id));
          if (done.status !== 'ok') continue;
          for (const [p, print] of done.produced) sources.push({ id, p, x: print.x });
        }
        const clash = copyClash(sources);
        if (clash) {
          return {
            status: 'clash',
            finding: {
              guardrail: REGISTRY_ID,
              path: MANIFEST,
              subject: `fresh files that registry ${r.id} reads cannot lie in one directory`,
              message: `registry ${r.id}: registry ${clash.file} produces the file ${clash.path} and registry ${clash.below} produces files below it, so their fresh files cannot lie in one directory; registry ${r.id} was not run`,
              instead: `give the outputs of registries ${clash.file} and ${clash.below} different paths, then run ${checkCommand(ctx.model)} again`,
            },
          };
        }
        for (const { id, p, x } of sources) {
          const from = /** @type {string} */ (dirs.get(id));
          guardedFs(r, `copy ${p} of registry ${id}`, () => {
            mkdirSync(dirname(join(dir, p)), { recursive: true });
            copyFileSync(join(from, p), join(dir, p));
            chmodSync(join(dir, p), x ? 0o755 : 0o644);
          });
          copied.add(p);
        }
      }
      const before = walk(dir, r.id);
      const started = performance.now();
      const failure = await runRegistry(ctx.run, r, root, dir, ctx.prepared);
      if (failure?.timedOut) {
        commandNotices(ctx.notice, r.id, failure);
        const t = timeLimitText(r, failure);
        throw toolError(t.message, t.instead);
      }
      const seconds = (performance.now() - started) / 1000;
      const after = walk(dir, r.id);
      const { findings: writes, bad } = writeFindings(order, r, before, after);
      if (failure) return { status: 'failed', failure, writes };
      /** @type {Map<string, { x: boolean, hash: string }>} */
      const produced = new Map();
      for (const [p, print] of after) {
        if (print === 'other' || bad.has(p) || !matchAny(p, r.outputs)) continue;
        if (copied.has(p) && samePrint(before.get(p), print)) continue;
        produced.set(p, print);
      }
      return { status: 'ok', produced, seconds, writes };
    });
  };
  for (const r of order) tasks.set(r.id, one(r));
  const settled = await Promise.allSettled(order.map((r) => /** @type {Promise<Outcome>} */ (tasks.get(r.id))));
  /** @type {Map<string, Outcome>} */
  const out = new Map();
  for (const [i, s] of settled.entries()) {
    if (s.status === 'rejected') throw s.reason;
    out.set(/** @type {Registry} */ (order[i]).id, s.value);
  }
  return out;
}

/**
 * @param {string} root
 * @param {readonly Registry[]} registries
 * @param {Index} index
 * @param {(line: string) => void} notice
 */
async function refuseConvertedLineEnds(root, registries, index, notice) {
  const owned = [...index.keys()].filter((p) => owners(registries, p).length > 0).sort();
  const converted = await viaGit(convertedLineEnds(root, owned.map((p) => `:(literal)${p}`)), notice, root);
  if (converted.length === 0) return;
  const first = /** @type {string} */ (converted[0]);
  const more = converted.length > 1 ? ` (and ${converted.length - 1} more registry output(s))` : '';
  throw new ToolError('S2-EOL', `${first} has CRLF line ends in the work tree but LF in the index, so a byte comparison cannot judge it${more}`, `check out with LF line ends (git config core.autocrlf false, then git checkout -- ${quotedPathspec(first)})`);
}

/**
 * A fresh directory in the temporary directory, which must exist, be a directory and lie outside
 * the tree; it is checked before anything is created.
 * @param {string} root
 * @returns {string}
 */
function baseDirectory(root) {
  const tmp = tmpdir();
  const instead = 'set TMPDIR to an existing directory outside the repository';
  let real;
  try {
    real = statSync(tmp).isDirectory() ? realpathSync(tmp) : null;
  } catch (err) {
    if (systemCode(err) === null) throw err;
    real = null;
  }
  if (real === null) throw toolError('cannot regenerate the registries: the temporary directory (TMPDIR) does not exist or is no directory', instead);
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch (err) {
    const code = systemCode(err);
    if (code === null) throw err;
    throw toolError(`cannot regenerate the registries: the root of the tree cannot be resolved (${code})`, 'run the check in an existing, readable work tree');
  }
  if (real === realRoot || real.startsWith(`${realRoot}${sep}`)) throw toolError('cannot regenerate the registries: the temporary directory (TMPDIR) lies inside the repository', instead);
  try {
    return mkdtempSync(join(real, 'square2-registries-'));
  } catch (err) {
    const code = systemCode(err);
    if (code === null) throw err;
    throw toolError(`cannot regenerate the registries: cannot create a directory in the temporary directory (TMPDIR) (${code})`, instead);
  }
}

/**
 * Regenerate every registry outside the repository and compare the result with the tree.
 * @param {CheckContext} ctx
 * @param {Architecture} m
 * @returns {Promise<RawFinding[]>}
 */
async function checkRegistries(ctx, m) {
  if (m.registries.length === 0) return [];
  const root = resolve(ctx.root);
  const order = orderOf(m.registries);
  const index = await viaGit(listIndex(root), ctx.notice, root);
  await refuseConvertedLineEnds(root, order, index, ctx.notice);
  const files = await ctx.files();
  const generate = generateCommand(ctx.model);
  const base = baseDirectory(root);
  const guard = onInterrupt(() => removeBase(base, () => {}));
  try {
    const outcomes = await regenerate(ctx, root, order, base);
    /** @type {RawFinding[]} */
    const findings = [];
    for (const r of order) {
      const o = /** @type {Outcome} */ (outcomes.get(r.id));
      if (o.status === 'skipped') {
        ctx.notice(`registry ${r.id}: not run, because registry ${o.blockedBy}, which it comes after, failed`);
        continue;
      }
      if (o.status === 'clash') {
        findings.push(o.finding);
        continue;
      }
      findings.push(...o.writes);
      if (o.status === 'failed') {
        noticeGroup(ctx.notice, o.failure.stderr.map((l) => `registry ${r.id}: ${l}`));
        findings.push({
          guardrail: REGISTRY_ID,
          path: MANIFEST,
          subject: `generator of registry ${r.id} failed`,
          message: `registry ${r.id}: the generator failed (${o.failure.why}) with a temporary output directory that check removes: ${o.failure.command}`,
          instead: `fix the cause and run ${checkCommand(ctx.model)} again (it regenerates the producers first); ${generate} runs the same chain in the checkout`,
        });
        continue;
      }
      findings.push(...compare({ root, r, produced: o.produced, index, files, generate }));
      ctx.notice(`registry ${r.id}: ${o.produced.size} file(s) regenerated and compared with the work tree (${o.seconds.toFixed(1)} s)`);
    }
    return findings;
  } finally {
    removeBase(base, ctx.notice);
    guard();
  }
}

/**
 * Remove the temporary directory: every directory below it is made writable first. It never
 * throws; when something is left, one notice says so.
 * @param {string} base
 * @param {(line: string) => void} notice
 */
function removeBase(base, notice) {
  /** @param {string} dir */
  const open = (dir) => {
    try {
      chmodSync(dir, 0o700);
      for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
    } catch {
      return;
    }
  };
  try {
    open(base);
    rmSync(base, { recursive: true, force: true });
  } catch {

  }
  if (existsSync(base)) notice(`registries: the temporary directory ${base} could not be removed completely`);
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'registries',
  fixtures: false,
  async check(ctx) {
    if (!ctx.guardrails.some((g) => g.id === REGISTRY_ID)) return { findings: [], version: 'builtin', unknown: [] };
    const m = ctx.model.architecture;
    if (!m) throw new ToolError('S2-MODEL', `${MANIFEST} is missing, and guardrail ${REGISTRY_ID} needs it`, `add ${MANIFEST}, or move guardrail ${REGISTRY_ID} out of observe and enforce`);
    return { findings: await checkRegistries(ctx, m), version: 'builtin', unknown: [] };
  },
};

/**
 * @param {string} glob
 * @returns {string[]} the segments of a glob before its first wildcard segment
 */
function fixedSegments(glob) {
  const parts = glob.replace(/^(?:\.\/)+/, '').split('/');
  const wild = parts.findIndex((s) => /[*?[{]/.test(s));
  return wild < 0 ? parts : parts.slice(0, wild);
}

/**
 * @param {string | Buffer} abs
 * @returns {import('node:fs').Stats | null} the entry without following a link, or null when it cannot be looked at
 */
function quietLstat(abs) {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (systemCode(err) === null) throw err;
    return null;
  }
}

/**
 * Every symbolic link at a path that an output glob matches, tracked or not, ignored or not. One
 * walk from the root, top down, in sorted order of the name bytes; it never enters a directory
 * named .git, never goes below a link, enters a directory only when an output glob can match below
 * it, skips regular files and directories it cannot read. Names are read as bytes, and the bytes
 * are used for every file-system call.
 * @param {string} root
 * @param {readonly string[]} globs
 * @param {Map<string, string>} found repository path to the text of the problem line
 */
function matchedLinks(root, globs, found) {
  /**
   * @param {string} rel
   * @param {Buffer} abs
   * @param {boolean} valid whether every name so far is valid UTF-8
   */
  const visit = (rel, abs, valid) => {
    /** @type {import('node:fs').Dirent<Buffer>[]} */
    let entries;
    try {
      entries = /** @type {any} */ (readdirSync(abs, { withFileTypes: true, encoding: 'buffer' }));
    } catch (err) {
      if (systemCode(err) === null) throw err;
      return;
    }
    for (const e of entries.sort((a, b) => Buffer.compare(a.name, b.name))) {
      const name = e.name.toString('utf8');
      if (name === '.git') continue;
      const ok = valid && Buffer.from(name, 'utf8').equals(e.name);
      const p = rel === '' ? name : `${rel}/${name}`;
      const child = Buffer.concat([abs, Buffer.from('/'), e.name]);
      let link = e.isSymbolicLink();
      let dir = e.isDirectory();
      if (!link && !dir && !e.isFile()) {
        const st = quietLstat(child);
        link = st?.isSymbolicLink() ?? false;
        dir = st?.isDirectory() ?? false;
      }
      if (link) {
        if (matchAny(p, globs)) found.set(p, ok ? p : JSON.stringify(p));
      } else if (dir && globs.some((g) => globCanMatchBelow(p, g))) {
        visit(p, child, ok);
      }
    }
  };
  visit('', Buffer.from(root), true);
}

/**
 * The first symbolic link, in sorted order of repository paths, through which a generator in the
 * checkout could write: a link at a path that an output glob matches, a link on the fixed part of
 * an output glob, or a link above a tracked output.
 * @param {string} root
 * @param {readonly Registry[]} registries
 * @param {Index} index
 * @returns {{ path: string, shown: string } | undefined}
 */
function linkOnTheWay(root, registries, index) {
  const globs = registries.flatMap((x) => x.outputs);
  /** @type {Map<string, string>} */
  const found = new Map();
  matchedLinks(root, globs, found);
  /** @type {Map<string, boolean>} */
  const known = new Map();
  /** @param {string} p */
  const isLink = (p) => {
    let v = known.get(p);
    if (v === undefined) {
      v = quietLstat(join(root, p))?.isSymbolicLink() ?? false;
      known.set(p, v);
    }
    return v;
  };
  /** @param {string[]} parts */
  const firstLink = (parts) => {
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if (isLink(p)) return p;
      const st = quietLstat(join(root, p));
      if (st === null || !st.isDirectory()) return undefined;
    }
    return undefined;
  };
  for (const g of globs) {
    const link = firstLink(fixedSegments(g).filter((x) => x !== ''));
    if (link !== undefined) found.set(link, link);
  }
  for (const p of index.keys()) {
    if (!matchAny(p, globs)) continue;
    const link = firstLink(p.split('/').slice(0, -1));
    if (link !== undefined) found.set(link, link);
  }
  const first = [...found.keys()].sort()[0];
  return first === undefined ? undefined : { path: first, shown: /** @type {string} */ (found.get(first)) };
}

/**
 * @param {string} glob
 * @returns {boolean} whether one of the first 256 examples of the glob is .git or a path below it,
 * compared without case
 */
function namesGitDirectory(glob) {
  return globExamples(glob, 256).some((ex) => /** @type {string} */ (ex.split('/')[0]).toLowerCase() === '.git');
}

/**
 * Run every registry in the checkout (`{out}` is the tree root), in dependency order, one after
 * the other, and stop at the first failure. Nothing runs while a symbolic link sits where a
 * generator could write through it, or while an output glob points into .git. Every prepare command
 * and generator gets the variables that `policy.env` of the model names (the runner is wrapped
 * here, so a caller passes the plain one).
 * @param {{ root: string, model: Model, run: Run, notice: (line: string) => void }} args `notice` gets raw
 * text (a line of a generator's standard error as it is); the place that prints it makes it one printable line
 * @returns {Promise<{ problems: string[], status: string[] }>} problem lines, and the short git
 * status of the paths the outputs match
 */
export async function generateRegistries({ root, model, run: given, notice }) {
  const run = withEnv(given, model.policy.env);
  const registries = model.architecture?.registries ?? [];
  if (registries.length === 0) return { problems: [], status: [] };
  root = resolve(root);
  const order = orderOf(registries);
  const status = () => viaGit(shortStatus(root, (p) => owners(registries, p).length > 0), notice, root);
  const generate = generateCommand(model);
  const intoGit = order.find((r) => r.outputs.some(namesGitDirectory));
  if (intoGit) {
    const glob = /** @type {string} */ (intoGit.outputs.find(namesGitDirectory));
    return {
      problems: [formatFinding({ guardrail: REGISTRY_ID, path: MANIFEST, message: `registries/${intoGit.id} output "${glob}" lies below .git; nothing was run`, instead: `remove the output from registry ${intoGit.id}, then run ${generate} again` })],
      status: await status(),
    };
  }
  const index = await viaGit(listIndex(root), notice, root);
  const found = linkOnTheWay(root, order, index);
  if (found !== undefined) {
    const linked = found.path;
    const tracked = index.get(linked)?.mode === '120000';
    const holds = index.has(linked) || [...index.keys()].some((p) => p.startsWith(`${linked}/`));
    const instead = tracked
      ? registries.some((x) => matchAny(linked, x.outputs))
        ? `remove the tracked link (git rm -- ${quotedPathspec(linked)}), then run ${generate} again`
        : `replace the tracked link with a directory (git rm -- ${quotedPathspec(linked)}, then mkdir -- ${quote(linked)}), then run ${generate} again`
      : holds
        ? `remove the link (rm -- ${quote(linked)}) and restore what git tracks there (git checkout -- ${quotedPathspec(linked)}), then run ${generate} again`
        : `remove the link (rm -- ${quote(linked)}), then run ${generate} again`;
    return {
      problems: [formatFinding({ guardrail: REGISTRY_ID, path: found.shown, message: 'is a symbolic link at or above a registry output, so generate would write outside what git can restore; nothing was run', instead })],
      status: await status(),
    };
  }
  await status();
  for (const r of order) {
    const failed = await runRegistry(run, r, root, root);
    if (failed) {
      noticeGroup(notice, failed.stderr.map((l) => `registry ${r.id}: ${l}`));
      const t = failed.timedOut
        ? timeLimitText(r, failed)
        : { message: `registry ${r.id}: the generator failed (${failed.why}); later registries were not run`, instead: `fix the cause and run ${failed.command}, then ${generate} again` };
      return { problems: [formatFinding({ guardrail: REGISTRY_ID, path: MANIFEST, message: t.message, instead: t.instead })], status: await status() };
    }
    notice(`registry ${r.id}: generated in place`);
  }
  return { problems: [], status: await status() };
}
