import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { compareStrings, sortedUnique } from '../base/canonical-json.mjs';
import { ToolError, escapeLine, formatDiagnostic } from '../base/diagnostics.mjs';
import { looksSecret } from '../base/secrets.mjs';
import { GitError, isShallow, listFiles, resolveBase, runGit } from '../base/git.mjs';
import { matchAny, matchGlob } from '../base/glob.mjs';
import { isOsError, run as processRun, withEnv } from '../base/process.mjs';
import { discoverJourneys } from '../checks/builtin/journeys.mjs';
import { MAX_OUTPUT, PNPM_ENV, PNPM_OPTIONS, TOOL_TIMEOUT_MS, discoverMembers, shown, toolCandidates } from '../checks/builtin/units.mjs';
import { realRoot } from '../checks/engine-util.mjs';
import { unitOf } from '../model/architecture.mjs';
import { MODEL_DIR, MODEL_FILES, loadModel, loadModelAt, readModelTexts } from '../model/load.mjs';
import { boundedRun } from './run.mjs';

/** @typedef {import('../base/process.mjs').Run} Run */
/** @typedef {import('../model/architecture.mjs').Architecture} Architecture */
/** @typedef {import('../checks/builtin/journeys.mjs').Journey} Journey */

/**
 * @typedef {object} Declared one journey as the base and the candidate declare it together
 * @property {string} id
 * @property {string} file
 * @property {'active' | 'planned'} status active when one side declares it active
 * @property {string[]} hermetic the scripts of the sides that run it (all sides when it is planned)
 * @property {string[]} covers
 * @property {string[]} units
 * @property {string[]} consumes
 * @property {string[]} zones
 * @property {string[]} stores
 */

/**
 * @typedef {object} Side the declarations of one model
 * @property {ReadonlyArray<{ id: string, path: string }>} units
 * @property {ReadonlyArray<{ id: string, paths: string[] }>} zones
 * @property {ReadonlyArray<{ id: string, owner: { file: string }, schema: string[], writers: string[] }>} stores
 */

/**
 * @typedef {object} SelectedJourney
 * @property {string} id
 * @property {string} file
 * @property {'active' | 'planned'} status
 * @property {string[]} hermetic
 * @property {string[]} reasons why it was selected, sorted
 */

/**
 * @typedef {object} Command one command of the selected active journeys
 * @property {string} command the command as it is printed
 * @property {string[]} argv
 * @property {string[]} journeys the ids of the journeys that name it, sorted
 */

/**
 * @typedef {object} Selection
 * @property {string} root the work tree; never printed
 * @property {boolean} all every journey is selected, because of a doubt
 * @property {string[]} reasons the doubts, sorted; empty when `all` is false
 * @property {string[]} paths the changed paths, sorted
 * @property {SelectedJourney[]} journeys sorted by id
 * @property {Command[]} commands sorted by command
 * @property {string[]} env the names of `policy.env` of the model of the work tree, which its commands receive
 */

/**
 * @typedef {object} SelectOptions
 * @property {string} root the work tree
 * @property {string | null} [base] the revision whose declarations join those of the work tree; without `files` the changes since it are the changed paths
 * @property {readonly string[] | null} [files] the changed paths, files and not directories; no diff runs. Without `base`, git only lists the files of a work tree, and a directory that is no work tree is walked without git
 * @property {Run} [run] the process runner; default: base/process.mjs
 * @property {string} [today] YYYY-MM-DD for the model
 * @property {(line: string) => void} [notice]
 */

/** The time limit of one selected command. */
export const COMMAND_TIMEOUT_MS = 3_600_000;

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

const PYTHON_REQUIREMENTS = String.raw`import json, re, sys, tomllib
from pathlib import Path
def normalized(name):
    return re.sub(r"[-_.]+", "-", name).lower()
packages = []
for path in sys.argv[1:]:
    with (Path(path) / "pyproject.toml").open("rb") as stream:
        data = tomllib.load(stream)
    project = data["project"]
    if {"dependencies", "optional-dependencies"}.intersection(project.get("dynamic", [])):
        raise ValueError(f"{path} declares dynamic dependencies; cannot determine its consumers")
    requirements = [*project.get("dependencies", []), *data.get("build-system", {}).get("requires", [])]
    for group in [*project.get("optional-dependencies", {}).values(), *data.get("dependency-groups", {}).values()]:
        requirements.extend(item for item in group if isinstance(item, str))
    requirements.extend(data.get("tool", {}).get("uv", {}).get("dev-dependencies", []))
    names = [normalized(re.match(r"[A-Za-z0-9_.-]+", item.strip()).group()) for item in requirements]
    packages.append(dict(path=path, name=normalized(project["name"]), dependencies=names))
print(json.dumps(packages))`;

const UV_PYTHON_FIND = Object.freeze(['python', 'find', '--system', '--no-project', '--no-config', '--no-python-downloads', '>=3.11']);

/** @param {unknown} err */
function isDoubt(err) {
  return err instanceof ToolError || err instanceof GitError;
}

/**
 * @param {unknown} err
 * @returns {boolean} whether it is the error of a program whose output passed the limit of the runner
 */
function isOutputLimit(err) {
  return err instanceof Error && /** @type {any} */ (err).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

/**
 * @param {string} prefix
 * @returns {string} a new directory below the temporary directory of the system
 */
function tempDirectory(prefix) {
  try {
    return mkdtempSync(join(realRoot(tmpdir()), prefix));
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot make a temporary directory (${err.code})`, 'make the temporary directory of the system writable');
  }
}

/**
 * @param {string} text
 * @param {string} root
 * @returns {string} the text without the paths of the root and of the temporary directory
 */
function scrubbed(text, root) {
  let out = text;
  for (const [abs, name] of [[realRoot(root), '.'], [resolve(root), '.'], [realRoot(tmpdir()), '<tmp>'], [resolve(tmpdir()), '<tmp>']]) {
    if (!abs || abs === '/') continue;
    const literal = abs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?:(?<=file://)|(?<![^\\s"'\x60(\\[=:,;<>]))${literal}(?=$|[/\\s"'\x60)\\]:,;<>])`, 'g'), name);
  }
  return escapeLine(out).replace(/[\u202a-\u202e\u2066-\u2069]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`);
}

/** The longest part of a line of a tool that goes out as a notice, in code points. */
const NOTICE_WIDTH = 400;

/** What goes out instead of a line of a tool that looks like a secret. */
export const SECRET_LINE = '[a line that looks like a secret is not shown]';

/**
 * @param {string} text
 * @param {string} root
 * @returns {string} a line of a tool as it may go out: a fixed text for a line that looks like a
 * secret, else without the paths of the root and of the temporary directory, escaped and cut
 */
function outLine(text, root) {
  if (looksSecret(text)) return SECRET_LINE;
  const chars = Array.from(scrubbed(text, root));
  return chars.length > NOTICE_WIDTH ? `${chars.slice(0, NOTICE_WIDTH).join('')}...` : chars.join('');
}

/**
 * @param {string} path
 * @returns {string} the path as a repository-relative POSIX path
 */
function changedPath(path) {
  if (typeof path !== 'string' || path === '') throw new ToolError('S2-USAGE', 'a changed path is empty', 'name each changed path relative to the repository root');
  const windows = process.platform === 'win32';
  const slashed = windows ? path.split('\\').join('/') : path;
  if (slashed.includes('\u0000')) throw new ToolError('S2-USAGE', `the changed path ${JSON.stringify(path)} holds the character U+0000`, 'name each changed path without U+0000');
  const segments = slashed.split('/');
  const kept = segments.filter((seg) => seg !== '' && seg !== '.');
  if (slashed.endsWith('/') || segments[segments.length - 1] === '.') throw new ToolError('S2-USAGE', `the changed path ${JSON.stringify(path)} names a directory`, 'name the changed files, not directories');
  if (slashed.startsWith('/') || (windows && /^[A-Za-z]:/.test(slashed)) || kept.includes('..') || kept.length === 0) {
    throw new ToolError('S2-USAGE', `the changed path ${JSON.stringify(path)} is not inside the repository`, 'name each changed path relative to the repository root');
  }
  return kept.join('/');
}

/**
 * The paths that differ between a commit and the work tree: staged, unstaged and untracked
 * (unignored) ones, both sides of a rename. Sorted.
 * @param {string} root
 * @param {string} commit a resolved commit id
 * @returns {Promise<string[]>}
 */
export async function changedPaths(root, commit) {
  if (commit.startsWith('-')) throw new GitError(`base ${JSON.stringify(commit)} does not name a commit`, { code: null, stderr: '' });
  const diff = await runGit(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', commit, '--']);
  if (diff.code !== 0) throw new GitError(`git diff failed: ${diff.stderr.trim()}`, { code: diff.code, stderr: diff.stderr });
  const others = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (others.code !== 0) throw new GitError(`git ls-files failed: ${others.stderr.trim()}`, { code: others.code, stderr: others.stderr });
  return sortedUnique(`${diff.stdout}${others.stdout}`.split('\0').filter(Boolean));
}

/**
 * Every regular file below the root, without `.git` and `node_modules` directories and without
 * following a link. Sorted, POSIX, repository-relative.
 * @param {string} root
 * @returns {string[]}
 */
function walkFiles(root) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} rel */
  const visit = (rel) => {
    let entries;
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch (err) {
      if (!isOsError(err)) throw err;
      throw new ToolError('S2-TOOL', `cannot list the directory ${rel || '.'} (${err.code})`, 'make the work tree readable and run again');
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) visit(path);
      } else if (entry.isFile()) out.push(path);
    }
  };
  visit('');
  return out.sort(compareStrings);
}

/**
 * @param {string} abs
 * @returns {'absent' | 'file' | 'directory' | 'other' | string} what the path is, without following a link; an error code when it cannot be looked at
 */
function entryKind(abs) {
  try {
    const st = lstatSync(abs);
    return st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other';
  } catch (err) {
    if (!isOsError(err)) throw err;
    return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'absent' : err.code;
  }
}

/**
 * The model of the work tree read from its fixed files, without a check that needs the history.
 * `.square2` that is no directory is refused before anything below it is opened; with `listed`
 * (the files of git), a fixed file that git does not list is refused.
 * @param {string} root
 * @param {string | undefined} today
 * @param {ReadonlySet<string> | null} listed
 * @returns {{ architecture: Architecture | null, policy: Record<string, any>, diagnostics: string[] }}
 */
function readTreeModel(root, today, listed) {
  /** @type {Partial<Record<keyof typeof MODEL_FILES, string>>} */
  const texts = {};
  /** @type {Set<string>} */
  const unusable = new Set();
  /** @type {string[]} */
  const extra = [];
  const instead = 'make it a regular file that git tracks or may track, inside the repository';
  const dir = entryKind(join(root, MODEL_DIR));
  if (dir !== 'absent' && dir !== 'directory') {
    extra.push(dir === 'file' || dir === 'other'
      ? formatDiagnostic('S2-MODEL', `${MODEL_DIR} is not a directory`, 'make .square2 a directory that holds the model files')
      : formatDiagnostic('S2-MODEL', `${MODEL_DIR} cannot be read (${dir})`, instead));
    for (const file of Object.values(MODEL_FILES)) unusable.add(file);
  } else if (dir === 'directory') {
    for (const key of /** @type {(keyof typeof MODEL_FILES)[]} */ (Object.keys(MODEL_FILES))) {
      const file = MODEL_FILES[key];
      const kind = entryKind(join(root, file));
      if (kind === 'absent') continue;
      unusable.add(file);
      if (kind === 'directory' || kind === 'other') extra.push(formatDiagnostic('S2-MODEL', `${file} is not a regular file`, instead));
      else if (kind !== 'file') extra.push(formatDiagnostic('S2-MODEL', `${file} cannot be read (${kind})`, instead));
      else if (listed && !listed.has(file)) extra.push(formatDiagnostic('S2-MODEL', `${file} is ignored by git or is no regular file inside the repository`, instead));
      else {
        try {
          texts[key] = readFileSync(join(root, file), 'utf8');
          unusable.delete(file);
        } catch (err) {
          if (!isOsError(err)) throw err;
          extra.push(formatDiagnostic('S2-MODEL', `${file} cannot be read (${err.code})`, instead));
        }
      }
    }
  }
  const parsed = readModelTexts(texts, { today, unusable });
  return { architecture: parsed.architecture, policy: parsed.policy, diagnostics: [...extra, ...parsed.diagnostics] };
}

/**
 * @param {Architecture} arch
 * @param {readonly string[]} files
 * @returns {boolean} whether the journey directory holds a journey file
 */
function hasJourneySources(arch, files) {
  return files.some((f) => posix.dirname(f) === arch.journeys.dir && posix.basename(f) !== 'README.md' && f.endsWith('.md'));
}

/**
 * @param {string} root
 * @param {Architecture} arch
 * @param {readonly string[]} files
 * @returns {Journey[]} the journeys of the tree; a tree without journey files and without active journeys has none
 */
function treeJourneys(root, arch, files) {
  if (!hasJourneySources(arch, files) && arch.journeys.status !== 'active') return [];
  return discoverJourneys(root, arch, files);
}

/**
 * The journeys of a commit, read from its tree through a temporary copy of the journey files and
 * the root package.json outside the repository.
 * @param {string} root
 * @param {string} commit
 * @param {Architecture} arch
 * @returns {Promise<Journey[]>}
 */
async function journeysAt(root, commit, arch) {
  const listing = await runGit(root, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (listing.code !== 0) throw new GitError(`git ls-tree failed: ${listing.stderr.trim()}`, { code: listing.code, stderr: listing.stderr });
  /** @type {Map<string, { mode: string, oid: string }>} */
  const entries = new Map();
  for (const record of listing.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, oid });
  }
  const files = [...entries.keys()].sort(compareStrings);
  if (!hasJourneySources(arch, files) && arch.journeys.status !== 'active') return [];
  const needed = files.filter((f) => f === 'package.json' || (posix.dirname(f) === arch.journeys.dir && f.endsWith('.md')));
  const inside = relative(realRoot(root), realRoot(tmpdir()));
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
    throw new ToolError('S2-TOOL', 'the temporary directory of the system lies inside the repository, so the journeys of the base would be copied into the tree', 'set TMPDIR to a directory outside the repository');
  }
  const copy = tempDirectory('square2-impact-');
  try {
    for (const file of needed) {
      const entry = /** @type {{ mode: string, oid: string }} */ (entries.get(file));
      if (entry.mode !== '100644' && entry.mode !== '100755') continue;
      const blob = await runGit(root, ['cat-file', 'blob', entry.oid]);
      if (blob.code !== 0) throw new GitError(`git cat-file failed: ${blob.stderr.trim()}`, { code: blob.code, stderr: blob.stderr });
      try {
        mkdirSync(dirname(join(copy, file)), { recursive: true });
        writeFileSync(join(copy, file), blob.stdout);
      } catch (err) {
        if (!isOsError(err)) throw err;
        throw new ToolError('S2-TOOL', `cannot copy ${file} of the base to a temporary directory (${err.code})`, 'make the temporary directory of the system writable');
      }
    }
    return discoverJourneys(copy, arch, files);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * @param {Run} run
 * @param {string[][]} prefixes
 * @param {readonly string[]} args
 * @param {{ cwd: string, extraEnv?: Record<string, string> }} opts
 * @param {string} label
 * @returns {Promise<string>} standard output of the first prefix that exists; a missing tool, a stop and an exit other than 0 are S2-TOOL
 */
async function toolOutput(run, prefixes, args, opts, label) {
  const instead = 'fix the workspace, or install the tool, and run again';
  for (const prefix of prefixes) {
    let res;
    try {
      res = await run([...prefix, ...args], { cwd: opts.cwd, timeoutMs: TOOL_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, ...(opts.extraEnv ? { extraEnv: { ...opts.extraEnv } } : {}) });
    } catch (err) {
      if (isOsError(err) && err.code === 'ENOENT') continue;
      if (isOsError(err)) throw new ToolError('S2-TOOL', `${label} could not run (${err.code})`, instead);
      if (isOutputLimit(err)) throw new ToolError('S2-TOOL', `${label} printed more than ${MAX_OUTPUT} bytes`, instead);
      throw err;
    }
    if (res.timedOut === true || typeof res.code !== 'number') throw new ToolError('S2-TOOL', `${label} was stopped (${res.signal ?? 'time limit'})`, instead);
    if (res.code !== 0) {
      const tail = `${res.stderr}\n${res.stdout}`.trim().split('\n').map((l) => l.trim()).filter(Boolean).slice(-1)[0] ?? '';
      const last = looksSecret(tail) ? SECRET_LINE : tail;
      throw new ToolError('S2-TOOL', `${label} exited ${res.code}: ${last}`, instead);
    }
    return res.stdout;
  }
  throw new ToolError('S2-TOOL', `cannot run ${label}: ${prefixes[0]?.[0] ?? 'the tool'} is not installed`, 'install the tool and run again');
}

/**
 * @param {string} text
 * @param {string} label
 * @returns {unknown}
 */
function parsedJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolError('S2-TOOL', `${label} printed no JSON`, 'check the version of the tool');
  }
}

/**
 * @param {string} path
 * @param {string} dir
 * @returns {boolean} whether the path lies in the directory
 */
function within(path, dir) {
  return dir === '.' || path === dir || path.startsWith(`${dir}/`);
}

/**
 * The dependents of the affected units through the pnpm and uv workspaces of the architecture.
 * Every pnpm and uv workspace is listed once, and null means that the members of one differ from
 * the units that the architecture declares for it; the root of a workspace with `root: "unit"` is a
 * member. The owners of a changed path are taken from every side (`sides`, by default the
 * architecture alone), and each owner that is a member of a workspace is affected. A changed path in
 * the directory of a workspace that lies, on some side, in none of its members but the root (in no
 * unit, in its root unit, or in a unit around the directory) makes every member of that workspace
 * affected; `memberChanges` gets these units for each such path. Then, round by round, every
 * workspace that holds a newly affected member is asked for the dependents of those members, until a
 * round adds no unit. A workspace whose members are all affected is not asked, and a member that a
 * pnpm workspace gave as a dependent is not asked again in that workspace. The result holds for each
 * unit the units that depend on it. A tool that fails is S2-TOOL.
 * @param {{ root: string, architecture: Architecture, files: readonly string[], paths: readonly string[], run: Run, memberChanges?: Map<string, Set<string>>, sides?: readonly Side[] }} options
 * @returns {Promise<Map<string, Set<string>> | null>}
 */
export async function workspaceDependents({ root, architecture: m, files, paths, run, memberChanges, sides: given }) {
  const sides = given ?? [m];
  const real = realRoot(root);
  const roots = { root: real, modelRoot: real };
  /** @type {any} */
  const ctx = { root: real, model: { root: real }, run };
  const unitIds = new Map(m.units.map((u) => [u.path, u.id]));
  const pathOf = new Map(m.units.map((u) => [u.id, u.path]));
  /** @type {Map<string, Set<string>>} */
  const graph = new Map(m.units.map((u) => [u.id, new Set()]));
  const sources = m.workspaces.filter((s) => s.kind === 'pnpm' || s.kind === 'uv');
  /** @type {Map<string, string[]>} */
  const membersOf = new Map();
  for (const source of sources) {
    const declared = m.units.filter((u) => (u.member_of ?? []).includes(source.id));
    const { paths: members, findings } = await discoverMembers(ctx, source, files, roots);
    if (findings.length) throw new ToolError('S2-TOOL', `the members of workspace ${source.id} cannot be listed`, 'run square2 check and fix the workspace');
    if (declared.length !== members.length || declared.some((u) => !members.includes(u.path))) return null;
    membersOf.set(source.id, members);
  }
  /** @type {Set<string>} */
  const affected = new Set();
  for (const path of paths) {
    const owners = sides.map((side) => unitOf(side.units, path));
    for (const owner of owners) if (owner && graph.has(owner.id)) affected.add(owner.id);
    for (const source of sources) {
      const dir = /** @type {string} */ (source.dir);
      if (!within(path, dir)) continue;
      if (!owners.some((owner) => !owner || within(dir, owner.path))) continue;
      const ids = /** @type {string[]} */ (membersOf.get(source.id)).map((p) => /** @type {string} */ (unitIds.get(p)));
      for (const id of ids) affected.add(id);
      if (memberChanges) memberChanges.set(path, new Set([...(memberChanges.get(path) ?? []), ...ids]));
    }
  }
  /** @type {Set<string>} */
  const asked = new Set();
  for (;;) {
    for (const source of sources) {
      const members = /** @type {string[]} */ (membersOf.get(source.id));
      const ids = members.map((p) => /** @type {string} */ (unitIds.get(p)));
      if (ids.every((id) => affected.has(id))) continue;
      const todo = ids.filter((id) => affected.has(id) && !asked.has(`${source.id}\u0000${id}`));
      if (!todo.length) continue;
      if (source.kind === 'uv') {
        for (const id of members.map((p) => /** @type {string} */ (unitIds.get(p)))) asked.add(`${source.id}\u0000${id}`);
        const label = 'uv python find';
        const python = (await toolOutput(run, toolCandidates(ctx, roots, 'uv'), UV_PYTHON_FIND, { cwd: real }, label)).trim();
        if (!python || !isAbsolute(python)) throw new ToolError('S2-TOOL', `${label} printed no Python program`, 'install a Python of version 3.11 or later');
        const listed = parsedJson(await toolOutput(run, [[python]], ['-I', '-c', PYTHON_REQUIREMENTS, ...members], { cwd: real }, 'python (the requirements of the uv members)'), 'python');
        if (!Array.isArray(listed)) throw new ToolError('S2-TOOL', 'python printed no list of packages', 'check the Python version');
        /** @type {Map<string, string | undefined>} */
        const byName = new Map(listed.map((/** @type {any} */ p) => [String(p?.name), unitIds.get(String(p?.path))]));
        for (const pkg of /** @type {any[]} */ (listed)) {
          const consumer = unitIds.get(String(pkg?.path));
          if (consumer === undefined || !Array.isArray(pkg?.dependencies)) continue;
          for (const name of pkg.dependencies) {
            const dependency = byName.get(String(name));
            if (dependency !== undefined && dependency !== consumer) graph.get(dependency)?.add(consumer);
          }
        }
        continue;
      }
      const dir = /** @type {string} */ (source.dir);
      const cwd = join(real, dir);
      for (const id of todo) {
        if (asked.has(`${source.id}\u0000${id}`)) continue;
        asked.add(`${source.id}\u0000${id}`);
        const path = /** @type {string} */ (pathOf.get(id));
        const target = relative(cwd, join(real, path)).split('\\').join('/') || '.';
        const label = `pnpm ls --filter ...{${target}}`;
        const store = tempDirectory('square2-pnpm-store-');
        let out;
        try {
          out = await toolOutput(run, [['pnpm']], [...PNPM_OPTIONS, `--config.store-dir=${store}`, 'ls', '-r', '--filter', `...{${target}}`, '--depth', '-1', '--json'], { cwd, extraEnv: { ...PNPM_ENV } }, label);
        } finally {
          rmSync(store, { recursive: true, force: true });
        }
        const rows = parsedJson(out, 'pnpm');
        if (!Array.isArray(rows)) throw new ToolError('S2-TOOL', `${label} printed no list of projects`, 'check the pnpm version');
        const consumers = /** @type {Set<string>} */ (graph.get(id));
        let self = false;
        for (const row of rows) {
          const abs = typeof row?.path === 'string' ? row.path : '';
          const rel = relative(real, abs).split('\\').join('/') || '.';
          if (!isAbsolute(abs) || rel === '..' || rel.startsWith('../')) throw new ToolError('S2-TOOL', `${label} reported a project outside the repository`, 'fix the workspace');
          if (rel === dir && source.root !== 'unit') continue;
          const member = unitIds.get(rel);
          if (member === undefined) return null;
          if (member === id) self = true;
          else {
            consumers.add(member);
            asked.add(`${source.id}\u0000${member}`);
          }
        }
        if (!self) throw new ToolError('S2-TOOL', `pnpm could not resolve the dependents of ${path}`, 'fix the workspace');
      }
    }
    let grew = false;
    for (const id of affected) {
      for (const consumer of graph.get(id) ?? []) {
        if (!affected.has(consumer)) {
          affected.add(consumer);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return graph;
}

/**
 * One record for each journey id over the sides (base first, candidate last): the lists are
 * joined, the file is the one of the last side that declares it.
 * @param {ReadonlyArray<readonly Journey[]>} sides
 * @returns {Declared[]}
 */
export function mergeJourneys(sides) {
  /** @type {Map<string, Journey[]>} */
  const byId = new Map();
  for (const side of sides) for (const j of side) byId.set(j.id, [...(byId.get(j.id) ?? []), j]);
  return [...byId.keys()].sort(compareStrings).map((id) => {
    const all = /** @type {Journey[]} */ (byId.get(id));
    const active = all.filter((j) => j.status === 'active');
    /** @param {'covers' | 'units' | 'consumes' | 'zones' | 'stores'} key */
    const joined = (key) => sortedUnique(all.flatMap((j) => j[key]));
    return {
      id,
      file: /** @type {Journey} */ (all[all.length - 1]).file,
      status: active.length ? 'active' : 'planned',
      hermetic: sortedUnique((active.length ? active : all).map((j) => j.hermetic)),
      covers: joined('covers'),
      units: joined('units'),
      consumes: joined('consumes'),
      zones: joined('zones'),
      stores: joined('stores'),
    };
  });
}

/**
 * The journeys that the changed paths select, from the declarations of every side. A path outside
 * every unit, a path that affects a unit that no journey owns, and dependents that are null select
 * every journey. `memberChanges` gives for a path the units that it affects through their workspace.
 * @param {{ sides: readonly Side[], journeys: readonly Declared[], paths: readonly string[], dependents?: Map<string, Set<string>> | null, memberChanges?: Map<string, Set<string>> }} input
 * @returns {{ all: boolean, reasons: string[], journeys: SelectedJourney[] }}
 */
export function chooseJourneys({ sides, journeys, paths, dependents = new Map(), memberChanges = new Map() }) {
  /** @type {Map<string, Set<string>>} */
  const why = new Map(journeys.map((j) => [j.id, new Set()]));
  /** @type {Set<string>} */
  const doubts = new Set();
  if (dependents === null && paths.length) doubts.add('the members of a workspace differ from the units that the architecture declares for it');
  const owned = new Set(journeys.flatMap((j) => j.units));
  for (const path of paths) {
    const p = shown(path);
    const units = sortedUnique(sides.map((s) => unitOf(s.units, path)?.id).filter((id) => id !== undefined));
    /** @type {Map<string, string>} */
    const affected = new Map(units.map((id) => [id, id]));
    /** @type {Set<string>} */
    const throughWorkspace = new Set();
    for (const id of memberChanges.get(path) ?? []) {
      if (affected.has(id)) continue;
      affected.set(id, id);
      throughWorkspace.add(id);
    }
    for (const [id, from] of affected) {
      for (const consumer of dependents?.get(id) ?? []) if (!affected.has(consumer)) affected.set(consumer, from);
    }
    const zones = sortedUnique(sides.flatMap((s) => s.zones.filter((z) => matchAny(path, z.paths)).map((z) => z.id)));
    const stores = sortedUnique(sides.flatMap((s) => s.stores.filter((st) => path === st.owner.file || matchAny(path, st.schema) || st.writers.some((z) => zones.includes(z))).map((st) => st.id)));
    if (!units.length) doubts.add(`${p} lies outside every unit`);
    for (const id of affected.keys()) if (!owned.has(id)) doubts.add(`${p} affects unit ${id}, which no journey owns`);
    /** @param {string} id */
    const affects = (id) => {
      const from = affected.get(id);
      if (from === id) return throughWorkspace.has(id) ? `${p} changes the workspace of unit ${id}` : `${p} changes unit ${id}`;
      return `${p} changes ${throughWorkspace.has(/** @type {string} */ (from)) ? 'the workspace of ' : ''}unit ${from}, on which unit ${id} depends`;
    };
    for (const j of journeys) {
      const reasons = /** @type {Set<string>} */ (why.get(j.id));
      if (j.file === path) reasons.add(`${p} is the journey file`);
      for (const glob of j.covers) if (matchGlob(path, glob)) reasons.add(`${p} matches covers ${glob}`);
      for (const id of j.units) if (affected.has(id)) reasons.add(affects(id));
      for (const id of j.consumes) if (affected.has(id)) reasons.add(`consumes: ${affects(id)}`);
      for (const id of j.zones) if (zones.includes(id)) reasons.add(`${p} lies in zone ${id}`);
      for (const id of j.stores) if (stores.includes(id)) reasons.add(`${p} touches store ${id}`);
    }
  }
  const reasons = sortedUnique([...doubts]);
  const all = reasons.length > 0;
  /** @type {SelectedJourney[]} */
  const selected = [];
  for (const j of journeys) {
    const own = sortedUnique([.../** @type {Set<string>} */ (why.get(j.id))]);
    if (!all && !own.length) continue;
    selected.push({ id: j.id, file: j.file, status: j.status, hermetic: j.hermetic, reasons: all ? reasons.map((r) => `every journey: ${r}`) : own });
  }
  return { all, reasons, journeys: selected };
}

/**
 * @param {string} root
 * @returns {Record<string, unknown>} the scripts of the root package.json of the work tree; none without that file
 */
function rootScripts(root) {
  let text;
  try {
    text = readFileSync(join(root, 'package.json'), 'utf8');
  } catch (err) {
    if (!isOsError(err)) throw err;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return {};
    throw new ToolError('S2-TOOL', `cannot read package.json (${err.code})`, 'make the file readable and run again');
  }
  /** @type {unknown} */
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new ToolError('S2-MODEL', 'package.json cannot be read as JSON', 'fix package.json');
  }
  const scripts = pkg !== null && typeof pkg === 'object' ? /** @type {any} */ (pkg).scripts : undefined;
  return scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts : {};
}

/**
 * One command for each script of the active journeys that the root package.json of the work tree
 * defines. A script that it does not define gets a notice for each journey that names it.
 * @param {string} root
 * @param {readonly SelectedJourney[]} journeys
 * @param {(line: string) => void} notice
 * @returns {Command[]}
 */
function commandsOf(root, journeys, notice) {
  const active = journeys.filter((j) => j.status === 'active');
  if (!active.length) return [];
  const scripts = rootScripts(root);
  /** @type {Map<string, string[]>} */
  const byScript = new Map();
  for (const j of active) {
    for (const script of j.hermetic) {
      const text = Object.hasOwn(scripts, script) ? scripts[script] : undefined;
      if (typeof text !== 'string' || text.trim() === '') {
        notice(`journey ${shown(j.id)}: the script ${JSON.stringify(script)} is not defined in package.json of the work tree, so it does not run`);
        continue;
      }
      byScript.set(script, [...(byScript.get(script) ?? []), j.id]);
    }
  }
  return [...byScript.keys()].sort(compareStrings).map((script) => ({
    command: `pnpm run ${script}`,
    argv: ['pnpm', 'run', script],
    journeys: sortedUnique(/** @type {string[]} */ (byScript.get(script))),
  }));
}

/**
 * @param {string} root
 * @param {{ architecture: Architecture | null, diagnostics: string[] }} model
 * @returns {Architecture | null}
 */
function candidateArchitecture(root, model) {
  if (model.diagnostics.length) {
    throw new ToolError('S2-MODEL', `the model of the work tree cannot be read (${model.diagnostics.length} problem(s)); the first: ${scrubbed(String(model.diagnostics[0]), root)}`, 'run square2 check, fix the model and run again');
  }
  return model.architecture;
}

/**
 * @param {string} root
 * @returns {Promise<string[]>} the files of the work tree as git lists them
 */
async function gitFiles(root) {
  try {
    return await listFiles(root);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    throw new ToolError('S2-TOOL', 'git cannot list the files of the work tree', 'repair the repository until git status works, then run again');
  }
}

/**
 * Whether the root is the top level of a git work tree, told by the `.git` entries of the root and
 * of the directories above it, without git. A root below the top level is S2-MODEL.
 * @param {string} root
 * @returns {boolean}
 */
function isWorkTree(root) {
  const top = realRoot(root);
  if (entryKind(join(top, '.git')) !== 'absent') return true;
  for (let dir = dirname(top); ; dir = dirname(dir)) {
    if (entryKind(join(dir, '.git')) !== 'absent') {
      throw new ToolError('S2-MODEL', '. is not the top level of its git work tree', 'run it at the top level of the work tree');
    }
    if (dirname(dir) === dir) return false;
  }
}

/**
 * @param {Architecture | null} m
 * @returns {string} the pnpm and uv workspaces of an architecture with their member units, as one text
 */
function workspaceShape(m) {
  if (!m) return '[]';
  return JSON.stringify(m.workspaces.filter((w) => w.kind === 'pnpm' || w.kind === 'uv').map((w) => ({
    id: w.id,
    kind: w.kind,
    dir: w.dir ?? null,
    root: w.root ?? null,
    members: m.units.filter((u) => (u.member_of ?? []).includes(w.id)).map((u) => `${u.id} ${u.path}`).sort(compareStrings),
  })).sort((x, y) => compareStrings(x.id, y.id)));
}

/**
 * @param {Architecture} base
 * @param {Architecture | null} candidate
 * @returns {boolean} whether the base declares a pnpm or uv workspace that the work tree does not declare with the same member units
 */
function workspacesDiffer(base, candidate) {
  const before = JSON.parse(workspaceShape(base));
  if (!before.length) return false;
  const after = new Map(JSON.parse(workspaceShape(candidate)).map((/** @type {any} */ w) => [w.id, JSON.stringify(w)]));
  return before.some((/** @type {any} */ w) => after.get(w.id) !== JSON.stringify(w));
}

/**
 * @param {string} root
 * @param {readonly string[]} paths
 * @returns {Promise<string[]>} the paths that the index of git tracks, also those deleted on disk; none without changed paths
 */
async function trackedFiles(root, paths) {
  if (!paths.length) return [];
  const r = await runGit(root, ['ls-files', '-z', '--cached']).catch((err) => {
    if (!(err instanceof GitError)) throw err;
    return null;
  });
  if (r === null || r.code !== 0) throw new ToolError('S2-TOOL', 'git cannot list the files of the index', 'repair the repository until git status works, then run again');
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * Refuse a changed path that names a directory of the tree, or a directory above a listed file.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {readonly string[]} files
 */
function refuseDirectories(root, paths, files) {
  const listed = [...files].sort(compareStrings);
  for (const path of paths) {
    const below = `${path}/`;
    let lo = 0;
    let hi = listed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareStrings(/** @type {string} */ (listed[mid]), below) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (entryKind(join(root, path)) === 'directory' || listed[lo]?.startsWith(below)) {
      throw new ToolError('S2-USAGE', `the changed path ${shown(path)} names a directory`, 'name the changed files, not directories');
    }
  }
}

/**
 * Select the journeys that the changed paths affect. The changed paths are `files` when they are
 * given (files, not directories; no diff runs), else the changes since `base`. With `base` the
 * declarations are those of the base and of the work tree together; with `files` alone only the
 * work tree counts: git lists its files when the root is the top level of a work tree, a directory
 * that is no work tree is walked, and no other git command runs. A doubt selects every journey: a
 * base that does not resolve, a shallow clone (or one that git cannot judge), a model or journeys
 * that cannot be read at the base, a pnpm or uv workspace of the base that the work tree does not
 * declare with the same members, a workspace tool that fails, a changed path outside every unit. A
 * model or journeys of the work tree that cannot be read are an error. Commands are made only for
 * scripts that the root package.json of the work tree defines.
 * @param {SelectOptions} options
 * @returns {Promise<Selection>}
 */
export async function selectJourneys(options) {
  const { root, base = null, files = null, run = processRun, today, notice = () => {} } = options;
  if (files === null && (base === null || base === undefined)) throw new ToolError('S2-USAGE', 'impact needs a base or the changed paths', 'pass --base <rev> or --files <path>...');
  /** @type {Set<string>} */
  const doubts = new Set();
  /** @param {string} reason @param {unknown} [err] */
  const doubt = (reason, err) => {
    doubts.add(reason);
    if (err instanceof ToolError) notice(outLine(err.line, root));
    else if (err instanceof GitError) notice(outLine(`[S2-HISTORY] ${err.message}`, root));
  };
  /** @type {Side[]} */
  const sides = [];
  /** @type {Journey[][]} */
  const journeySides = [];
  /** @type {string[]} */
  let paths = files === null ? [] : sortedUnique(files.map(changedPath));
  /** @type {string[]} */
  let treeFiles;
  /** @type {Architecture | null} */
  let arch;
  /** @type {Architecture | null} */
  let baseArch = null;
  /** @type {string[]} */
  let env = [];
  /**
   * @param {{ architecture: Architecture | null, policy?: Record<string, any>, diagnostics: string[] }} model
   * @returns {Architecture | null} the architecture of the work tree; `env` takes its declared names
   */
  const ofTree = (model) => {
    const a = candidateArchitecture(root, model);
    env = Array.isArray(model.policy?.env) ? model.policy.env.filter((n) => typeof n === 'string') : [];
    return a;
  };
  if (base === null || base === undefined) {
    const workTree = isWorkTree(root);
    treeFiles = workTree ? await gitFiles(root) : walkFiles(root);
    refuseDirectories(root, paths, workTree ? [...treeFiles, ...await trackedFiles(root, paths)] : treeFiles);
    arch = ofTree(readTreeModel(root, today, workTree ? new Set(treeFiles) : null));
  } else {
    const named = base;
    let history = true;
    try {
      if (await isShallow(root)) {
        history = false;
        doubt('the clone is shallow, so the base cannot be compared');
      }
    } catch (err) {
      if (!isDoubt(err)) throw err;
      history = false;
      doubt('git cannot tell whether the clone is shallow', err);
    }
    if (!history) {
      if (!isWorkTree(root)) throw new ToolError('S2-MODEL', '. is not inside a git work tree', 'run it at the top level of a git work tree');
      treeFiles = await gitFiles(root);
      refuseDirectories(root, paths, [...treeFiles, ...await trackedFiles(root, paths)]);
      arch = ofTree(readTreeModel(root, today, new Set(treeFiles)));
    } else {
      arch = ofTree(await loadModel(root, { today, notice: (line) => notice(outLine(line, root)) }));
      treeFiles = await gitFiles(root);
      refuseDirectories(root, paths, [...treeFiles, ...await trackedFiles(root, paths)]);
      /** @type {string | null} */
      let commit = null;
      try {
        commit = await resolveBase(root, { base: named });
      } catch (err) {
        if (!isDoubt(err)) throw err;
        doubt(`the base ${JSON.stringify(named)} does not name a commit`, err);
      }
      if (commit !== null) {
        if (files === null) {
          try {
            paths = await changedPaths(root, commit);
          } catch (err) {
            if (!isDoubt(err)) throw err;
            doubt(`the changes since the base ${JSON.stringify(named)} cannot be listed`, err);
          }
        }
        try {
          const at = await loadModelAt(root, commit, { today });
          if (at.present) {
            if (at.model.diagnostics.length) doubt(`the model of the base ${JSON.stringify(named)} cannot be read`);
            else if (at.model.architecture) {
              baseArch = at.model.architecture;
              sides.push(baseArch);
              try {
                journeySides.push(await journeysAt(root, commit, baseArch));
              } catch (err) {
                if (!isDoubt(err)) throw err;
                doubt(`the journeys of the base ${JSON.stringify(named)} cannot be read`, err);
              }
            }
          }
        } catch (err) {
          if (!isDoubt(err)) throw err;
          doubt(`the model of the base ${JSON.stringify(named)} cannot be read`, err);
        }
      }
    }
  }
  if (baseArch && workspacesDiffer(baseArch, arch)) doubt('the work tree does not declare the pnpm and uv workspaces of the base with the same member units');
  if (arch) {
    sides.push(arch);
    journeySides.push(treeJourneys(root, arch, treeFiles));
  }
  const journeys = mergeJourneys(journeySides);
  /** @type {Map<string, Set<string>> | null} */
  let dependents = new Map();
  /** @type {Map<string, Set<string>>} */
  const memberChanges = new Map();
  if (arch && paths.length && !doubts.size && !chooseJourneys({ sides, journeys, paths }).all) {
    try {
      dependents = await workspaceDependents({ root, architecture: arch, files: treeFiles, paths, run, memberChanges, sides });
    } catch (err) {
      if (!isDoubt(err)) throw err;
      doubt('a workspace tool failed, so the dependents of the changed units are unknown', err);
    }
  }
  const chosen = chooseJourneys({ sides, journeys, paths, dependents, memberChanges });
  const reasons = sortedUnique([...doubts, ...chosen.reasons]);
  const all = reasons.length > 0;
  const selected = all
    ? journeys.map((j) => ({ id: j.id, file: j.file, status: j.status, hermetic: j.hermetic, reasons: reasons.map((r) => `every journey: ${r}`) }))
    : chosen.journeys;
  return { root, all, reasons, paths, journeys: selected, commands: commandsOf(root, selected, notice), env };
}

/**
 * @param {string} text
 * @returns {string} JSON text with U+007F to U+009F, U+2028 and U+2029 escaped
 */
function safeJson(text) {
  return text.replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * @param {string} text
 * @returns {string} the text with every control character written as \\uXXXX
 */
function printable(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The lines that impact prints: the selected journey ids; with `explain` the doubts and the
 * reasons of each journey; with `json` one JSON document.
 * @param {Selection} result
 * @param {{ explain?: boolean, json?: boolean }} [opts]
 * @returns {string[]}
 */
export function impactLines(result, { explain = false, json = false } = {}) {
  if (json) {
    const doc = {
      all: result.all,
      reasons: result.reasons,
      paths: result.paths,
      journeys: result.journeys.map((j) => ({ id: j.id, file: j.file, status: j.status, hermetic: j.hermetic, reasons: j.reasons })),
      commands: result.commands.map((c) => ({ command: c.command, journeys: c.journeys })),
    };
    return [safeJson(JSON.stringify(doc))];
  }
  if (!explain) return result.journeys.map((j) => shown(j.id));
  /** @type {string[]} */
  const lines = result.reasons.map((r) => `all journeys: ${printable(r)}`);
  for (const j of result.journeys) {
    const planned = j.status === 'planned' ? ' (planned, not run)' : '';
    lines.push(`${shown(j.id)}${planned}: ${j.reasons.map(printable).join('; ')}`);
  }
  lines.push(`impact: ${result.journeys.length} selected, ${result.commands.length} command(s)`);
  return lines;
}

/**
 * @param {string} text
 * @param {number} count
 * @returns {string[]} the last non-empty lines
 */
function lastLines(text, count) {
  return text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '').slice(-count);
}

/**
 * @typedef {object} CommandResult
 * @property {'PASS' | 'FAIL'} status
 * @property {string} command
 * @property {number} seconds
 * @property {string[]} journeys
 */

/**
 * @param {CommandResult} r
 * @returns {string}
 */
export function resultLine(r) {
  return `${r.status} ${r.command} (${r.seconds.toFixed(1)}s): ${r.journeys.map(shown).join(', ')}`;
}


/**
 * Run each distinct command of the selected active journeys once, at most `concurrency` at a time,
 * without a shell and with the allow-listed environment and the variables that `env` of the
 * selection names. Each result line goes to `notice` when
 * its command ends, after the last lines of the standard output and the standard error of a failed
 * command. The seconds are the run time of the program, without the wait for a free place. A
 * command that prints more than the output limit fails. A command whose program cannot be started
 * is S2-TOOL; any error leaves only after every command has ended.
 * @param {Selection} result
 * @param {{ kind?: string, run?: Run, concurrency?: number, notice?: (line: string) => void, timeoutMs?: number }} [opts]
 * @returns {Promise<{ failed: boolean, results: CommandResult[] }>}
 */
export async function runSelected(result, opts = {}) {
  const { kind = 'hermetic', run = processRun, concurrency = 1, notice = () => {}, timeoutMs = COMMAND_TIMEOUT_MS } = opts;
  if (kind !== 'hermetic') throw new ToolError('S2-USAGE', `impact cannot run the kind ${JSON.stringify(kind)}`, 'pass --run hermetic');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new ToolError('S2-USAGE', `the concurrency ${String(concurrency)} is no whole number of 1 or more`, 'give a whole number of 1 or more');
  /** @type {Map<string[], number>} */
  const starts = new Map();
  const declared = withEnv(run, result.env);
  /** @type {Run} */
  const timed = (argv, o) => {
    starts.set(argv, performance.now());
    return declared(argv, o);
  };
  const bounded = boundedRun(timed, concurrency);
  /** @type {string[]} */
  const notStarted = [];
  /** @param {string} line */
  const shownLine = (line) => `  ${outLine(line, result.root)}`;
  const settled = await Promise.allSettled(result.commands.map(async (c) => {
    const argv = [...c.argv];
    /** @type {import('../base/process.mjs').RunResult | null} */
    let res = null;
    let overflow = false;
    try {
      res = await bounded(argv, { cwd: result.root, timeoutMs, maxBuffer: MAX_OUTPUT });
    } catch (err) {
      if (isOutputLimit(err)) overflow = true;
      else if (isOsError(err)) {
        notStarted.push(`${c.command} (${err.code})`);
        return null;
      } else throw err;
    }
    const started = starts.get(argv);
    const seconds = started === undefined ? 0 : Math.round((performance.now() - started) / 100) / 10;
    /** @type {CommandResult} */
    const r = { status: res !== null && res.code === 0 ? 'PASS' : 'FAIL', command: c.command, seconds, journeys: c.journeys };
    if (r.status === 'FAIL') {
      if (overflow) notice(`  ${c.command} printed more than the output limit of ${MAX_OUTPUT} bytes`);
      if (res?.timedOut) notice(`  ${c.command} was stopped by the time limit of ${timeoutMs / 1000} s`);
      if (res) for (const line of [...lastLines(res.stdout, 20), ...lastLines(res.stderr, 20)]) notice(shownLine(line));
    }
    notice(resultLine(r));
    return r;
  }));
  await bounded.idle();
  const thrown = settled.find((s) => s.status === 'rejected');
  if (thrown) throw /** @type {PromiseRejectedResult} */ (thrown).reason;
  if (notStarted.length) {
    throw new ToolError('S2-TOOL', `cannot start ${sortedUnique(notStarted).join(', ')}`, 'install the program and run again');
  }
  /** @type {CommandResult[]} */
  const results = [];
  for (const s of settled) if (s.status === 'fulfilled' && s.value) results.push(s.value);
  return { failed: results.some((r) => r.status === 'FAIL'), results };
}
