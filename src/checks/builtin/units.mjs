import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative } from 'node:path';
import { ToolError } from '../../base/diagnostics.mjs';
import { isRegularFile } from '../../base/git.mjs';
import { matchGlob } from '../../base/glob.mjs';
import { isOsError } from '../../base/process.mjs';
import { directoriesOf } from '../../model/architecture.mjs';
import { noticeProgram, realRoot } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').CheckContext} CheckContext */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../model/architecture.mjs').Architecture} Architecture */
/** @typedef {import('../../model/architecture.mjs').Workspace} Workspace */

export const UNIT_IDS = Object.freeze(['ARCH-UNIT', 'ARCH-TSCONFIG', 'ARCH-EXPORTS']);

const MANIFEST = '.square2/architecture.json';

/** The time limit of one workspace tool. */
export const TOOL_TIMEOUT_MS = 120_000;

const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * The options of pnpm: no hook file of the tree, no other pnpm version, no network. Then comes
 * `--config.store-dir=<a new, empty directory outside the tree>` and the listing.
 */
export const PNPM_OPTIONS = Object.freeze(['--config.ignore-pnpmfile=true', '--config.manage-package-manager-versions=false', '--config.offline=true']);
export const PNPM_LIST = Object.freeze(['ls', '-r', '--depth', '-1', '--json']);
export const UV_ARGS = Object.freeze(['workspace', 'list', '--paths', '--no-config']);

const PNPM_LISTING = 'ls -r --depth -1 --json';
const UV_LISTING = 'workspace list --paths';

/** The environment that pnpm gets: Corepack downloads nothing, and pnpm manages no version of itself. */
export const PNPM_ENV = Object.freeze({ COREPACK_ENABLE_NETWORK: '0', npm_config_manage_package_manager_versions: 'false' });

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const NEEDS_JSON = /[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * A printable form of a name from the tree or from a tool that no other name has: a name with a
 * control character, a `"`, a `\` or a lone surrogate is written as JSON, with `\uXXXX` also for
 * the characters that JSON leaves as they are; every other name as it is.
 * @param {string} text
 * @returns {string}
 */
export function shown(text) {
  if (!NEEDS_JSON.test(text)) return text;
  return JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * @param {string} text
 * @returns {string} the name in quotes, unless shown() has quoted it already
 */
function quoted(text) {
  const s = shown(text);
  return s === text ? `"${text}"` : s;
}

/**
 * @param {string} tool
 * @param {string} reported
 * @returns {ToolError}
 */
function unrepresentable(tool, reported) {
  return toolError(`${tool} reported ${JSON.stringify(reported)}, which is no member directory with a representable path (a path with a line break or another control character cannot be represented)`, 'rename the member directory, or fix the workspace');
}

/**
 * @param {CheckContext} ctx
 * @param {string} id
 * @returns {Architecture}
 */
function architectureOf(ctx, id) {
  const arch = ctx.model.architecture;
  if (!arch) throw new ToolError('S2-MODEL', `${MANIFEST} is missing, and guardrail ${id} needs it`, `add ${MANIFEST}, or move guardrail ${id} out of observe and enforce`);
  return arch;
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
 * @typedef {object} Roots
 * @property {string} root the real path of the checked tree
 * @property {string} modelRoot the real path of the repository of the model
 */

/**
 * Programs tried in order for each owner tool, as argv prefixes: uv from PATH, then where its
 * installer puts it; tsc from `ctx.resolveBin` when the context has it, then below the repository
 * of the model, then from PATH.
 * @param {CheckContext} ctx
 * @param {Roots} roots
 * @param {'pnpm' | 'tsc' | 'uv'} tool
 * @returns {string[][]}
 */
export function toolCandidates(ctx, roots, tool) {
  if (tool === 'pnpm') return [['pnpm']];
  if (tool === 'uv') return [['uv'], [join(homedir(), '.local', 'bin', 'uv')]];
  /** @type {string[][]} */
  const out = [];
  if (ctx.resolveBin) {
    /** @type {unknown} */
    let prefix;
    try {
      prefix = ctx.resolveBin('tsc', 'typescript');
    } catch (err) {
      if (!(err instanceof ToolError && err.code === 'S2-ENGINE-MISSING')) throw err;
    }
    if (prefix !== undefined) {
      if (!Array.isArray(prefix) || prefix.length === 0 || !prefix.every((a) => typeof a === 'string' && a !== '')) {
        throw toolError('the resolver of the context gave no program for tsc', 'give tsc as a non-empty list of arguments, or install typescript in the repository');
      }
      out.push(prefix);
    }
  }
  out.push([join(roots.modelRoot, 'node_modules', '.bin', 'tsc')], ['tsc']);
  return out;
}

/** @param {string} path */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Start the first candidate of a tool that exists. A missing tool, one that cannot start, one whose
 * output passes the limit and one stopped by a signal or the time limit are `S2-TOOL`; the exit code
 * is for the caller. Any other error of the runner is a fault of the tool and is not caught.
 * @param {CheckContext} ctx
 * @param {Roots} roots
 * @param {'pnpm' | 'tsc' | 'uv'} tool
 * @param {readonly string[]} args
 * @param {string} cwd absolute
 * @param {string} instead
 * @param {Record<string, string>} [extraEnv]
 * @param {string} [label] how a diagnostic names the command
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function runTool(ctx, roots, tool, args, cwd, instead, extraEnv, label = `${tool} ${args.join(' ')}`) {
  const shownRoots = [roots.root, roots.modelRoot];
  if (!isDirectory(cwd)) throw toolError(`cannot run ${label}: the directory ${inside(roots.root, cwd) ?? inside(roots.modelRoot, cwd) ?? 'of the workspace'} does not exist`, instead);
  for (const prefix of toolCandidates(ctx, roots, tool)) {
    let res;
    try {
      res = await ctx.run([...prefix, ...args], { cwd, timeoutMs: TOOL_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, ...(extraEnv ? { extraEnv: { ...extraEnv } } : {}) });
    } catch (err) {
      const e = /** @type {any} */ (err);
      if (!isOsError(err) && !(err instanceof Error && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) throw err;
      if (e.code === 'ENOENT') continue;
      throw toolError(e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? `${label} could not run: it printed more than the output limit` : `${label} could not run: spawn ${errorCode(err)}`, instead);
    }
    if (res && res.timedOut === true) {
      noticeProgram(ctx.notice, label, res, shownRoots);
      throw toolError(`${label} was stopped by the time limit of ${TOOL_TIMEOUT_MS / 1000} s`, instead);
    }
    if (!res || typeof res.code !== 'number') {
      if (res) noticeProgram(ctx.notice, label, res, shownRoots);
      throw toolError(`${label} was stopped by ${res?.signal ?? 'a signal'} (the time limit is ${TOOL_TIMEOUT_MS / 1000} s)`, instead);
    }
    return { code: res.code, stdout: typeof res.stdout === 'string' ? res.stdout : '', stderr: typeof res.stderr === 'string' ? res.stderr : '' };
  }
  throw toolError(`cannot run ${label}: ${tool} is not installed`, instead);
}

/**
 * @param {string} root
 * @param {string} abs
 * @returns {string | null} the repository path, '.' for the root, or null outside the repository
 */
function inside(root, abs) {
  if (!isAbsolute(abs)) return null;
  const rel = relative(root, abs).split('\\').join('/');
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
  return rel === '' ? '.' : rel;
}

/** @param {unknown} err */
function errorCode(err) {
  const e = /** @type {any} */ (err);
  return e && typeof e.code === 'string' ? e.code : e instanceof Error ? e.message : String(e);
}

/**
 * The pnpm version that the nearest package.json of a workspace directory names in
 * `packageManager`, or null.
 * @param {string} root
 * @param {string} dir
 * @returns {string | null}
 */
function pinnedPnpm(root, dir) {
  for (let d = dir; ; d = posix.dirname(d)) {
    const abs = join(root, d, 'package.json');
    if (isRegularFile(abs, root)) {
      try {
        const pm = JSON.parse(readFileSync(abs, 'utf8'))?.packageManager;
        return typeof pm === 'string' && pm.startsWith('pnpm@') ? pm.slice('pnpm@'.length).split('+')[0] ?? null : null;
      } catch {
        return null;
      }
    }
    if (d === '.') return null;
  }
}

/**
 * The projects of the block that `tsc -b --verbose` prints after "Projects in this build:", up to
 * the first empty line; tsc ends these lines with CR LF on every platform. A line inside the block
 * that is no project line is a path that the list cannot show.
 * @param {string} stdout
 * @returns {string[]}
 */
function projectList(stdout) {
  const lines = stdout.split('\n').map((l) => l.replace(/\r$/, ''));
  const start = lines.findIndex((l) => l.includes('Projects in this build:'));
  if (start < 0) return [];
  /** @type {string[]} */
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (line === '') break;
    const m = /^ {4}\* (.+)$/.exec(line);
    if (!m) throw unrepresentable('tsc', line);
    out.push(String(m[1]));
  }
  return out;
}

/**
 * @typedef {object} Members
 * @property {string[]} paths member directories, sorted
 * @property {RawFinding[]} findings
 * @property {boolean} [failed] the members could not be listed
 */

/**
 * Members of one workspace, as its owner tool reports them: pnpm and uv run in the workspace
 * directory; tsc lists its solution build graph in one dry run. A pnpm or uv workspace whose
 * root is `unit` has its own directory as a member.
 * @param {CheckContext} ctx
 * @param {Workspace} source
 * @param {readonly string[]} files
 * @param {Roots} [roots]
 * @returns {Promise<Members>}
 */
export async function discoverMembers(ctx, source, files, roots = { root: realRoot(ctx.root), modelRoot: realRoot(ctx.model.root) }) {
  const listed = new Set(files);
  if (source.kind === 'directories') {
    const glob = /** @type {string} */ (source.glob);
    const paths = [...directoriesOf(files)].filter((d) => matchGlob(d, glob)).sort();
    const bad = paths.find((d) => CONTROL.test(d));
    if (bad !== undefined) throw unrepresentable(`the directories workspace ${source.id}`, bad);
    return { paths, findings: [] };
  }
  /** @type {Set<string>} */
  const members = new Set();
  if (source.kind === 'pnpm' || source.kind === 'uv') {
    const tool = source.kind;
    const dir = /** @type {string} */ (source.dir);
    const instead = `install ${tool} and fix the workspace in ${dir}`;
    const label = `${tool} ${tool === 'pnpm' ? PNPM_LISTING : UV_LISTING}`;
    let res;
    if (tool === 'pnpm') {
      const temp = realRoot(tmpdir());
      if (inside(roots.root, temp) !== null) {
        throw toolError('the temporary directory of the system lies inside the repository, so the empty store of pnpm would be made in the checked tree', 'set TMPDIR to a directory outside the repository');
      }
      let store;
      try {
        store = mkdtempSync(join(temp, 'square2-pnpm-store-'));
      } catch (err) {
        throw toolError(`cannot make an empty store directory for pnpm (${errorCode(err)})`, 'make the temporary directory of the system writable');
      }
      try {
        res = await runTool(ctx, roots, tool, [...PNPM_OPTIONS, `--config.store-dir=${store}`, ...PNPM_LIST], join(roots.root, dir), instead, PNPM_ENV, label);
      } finally {
        rmSync(store, { recursive: true, force: true });
      }
    } else {
      res = await runTool(ctx, roots, tool, UV_ARGS, join(roots.root, dir), instead, undefined, label);
    }
    if (res.code !== 0) {
      const output = `${res.stderr}\n${res.stdout}`;
      const configDependency = tool === 'pnpm' && /CONFIG_DEP/.test(output);
      const version = tool === 'pnpm' && !configDependency && /corepack|network access/i.test(output) ? pinnedPnpm(roots.root, dir) : null;
      const fix = configDependency
        ? 'the listing runs pnpm offline with an empty store, and this pnpm version cannot list a workspace with config dependencies that way: use a pnpm version that can, or declare the members with a workspace of kind directories'
        : version ? `install pnpm ${version}, the version that packageManager of package.json names, so that it runs without the network` : instead;
      noticeProgram(ctx.notice, label, res, [roots.root, roots.modelRoot]);
      throw toolError(`cannot list the ${tool} workspace in ${dir}: ${label} exited ${res.code}`, fix);
    }
    /** @type {unknown[]} */
    let printed;
    if (tool === 'pnpm') {
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {
        parsed = null;
      }
      if (!Array.isArray(parsed)) throw toolError(`pnpm printed no JSON list of projects for the workspace in ${dir}`, 'check the pnpm version');
      printed = parsed.map((/** @type {any} */ p) => (p !== null && typeof p === 'object' ? p.path : undefined));
    } else {
      printed = res.stdout.split('\n').map((l) => (process.platform === 'win32' ? l.replace(/\r$/, '') : l)).filter(Boolean);
    }
    const marker = tool === 'pnpm' ? 'package.json' : 'pyproject.toml';
    /** @type {string[]} */
    const reported = [];
    for (const p of printed) {
      const rel = typeof p === 'string' ? inside(roots.root, p) : null;
      if (rel === dir) continue;
      if (rel === null || rel === '.' || CONTROL.test(rel)) {
        throw toolError(`${tool} reported ${JSON.stringify(p)}, which is no member directory with a listed ${marker} (a path with a line break cannot be represented)`, 'rename the member directory, or fix the workspace');
      }
      reported.push(rel);
    }
    for (const rel of reported) {
      if (!listed.has(`${rel}/${marker}`)) {
        throw toolError(`${tool} reported the member ${rel} of the workspace in ${dir}, whose ${marker} git does not list`, `track ${rel}/${marker}, or remove the directory from the workspace`);
      }
      members.add(rel);
    }
    if (source.root === 'unit') members.add(dir);
    return { paths: [...members].sort(), findings: [] };
  }
  const solution = /** @type {string} */ (source.file);
  const args = ['-b', '--dry', '--verbose', '--pretty', 'false', '--locale', 'en', solution.startsWith('-') ? `./${solution}` : solution];
  const res = await runTool(ctx, roots, 'tsc', args, roots.root, `install typescript in the repository or on PATH, and fix the solution ${solution}`);
  if (res.code !== 0) {
    noticeProgram(ctx.notice, `tsc ${args.join(' ')}`, res, [roots.root, roots.modelRoot]);
    return {
      paths: [],
      failed: true,
      findings: [{
        guardrail: 'ARCH-TSCONFIG',
        path: solution,
        subject: `solution graph of workspace ${source.id} cannot be listed`,
        message: `cannot list the solution graph: tsc ${args.join(' ')} exited ${res.code}`,
        instead: 'fix the solution and its project references',
      }],
    };
  }
  const projects = projectList(res.stdout).map((p) => posix.normalize(p));
  if (!projects.includes(solution)) throw toolError(`tsc printed no project list containing the solution ${solution}`, 'check the TypeScript version');
  /** @type {RawFinding[]} */
  const findings = [];
  for (const target of projects) {
    if (target === solution) continue;
    if (target === 'tsconfig.json') {
      findings.push({
        guardrail: 'ARCH-TSCONFIG',
        path: solution,
        subject: `reference tsconfig.json of workspace ${source.id} is no project tsconfig.json`,
        message: 'references tsconfig.json at the root of the repository, which is no project tsconfig.json of a unit directory',
        instead: 'reference the unit directory (its tsconfig.json)',
      });
    } else if (!listed.has(target) || posix.basename(target) !== 'tsconfig.json') {
      findings.push({
        guardrail: 'ARCH-TSCONFIG',
        path: solution,
        subject: `reference ${shown(target)} of workspace ${source.id} is no project tsconfig.json`,
        message: `references ${shown(target)}, which is not a listed project tsconfig.json`,
        instead: 'reference the unit directory (its tsconfig.json)',
      });
    } else if (CONTROL.test(target)) {
      throw unrepresentable('tsc', target);
    } else members.add(posix.dirname(target));
  }
  return { paths: [...members].sort(), findings };
}

/**
 * Workspace members, the TypeScript solutions and the unit directories agree with the
 * architecture. Workspaces of kind tsconfig run only for ARCH-TSCONFIG, the others only for
 * ARCH-UNIT.
 * @param {CheckContext} ctx
 * @param {Roots} roots
 * @param {Architecture} m
 * @param {readonly string[]} files
 * @param {Set<string>} ids
 * @returns {Promise<RawFinding[]>}
 */
async function checkUnits(ctx, roots, m, files, ids) {
  /** @type {RawFinding[]} */
  const out = [];
  const listed = new Set(files);
  const byPath = new Map(m.units.map((u) => [u.path, u]));
  if (ids.has('ARCH-UNIT')) {
    for (const unit of m.units) {
      if (!files.some((f) => f.startsWith(`${unit.path}/`))) {
        out.push({ guardrail: 'ARCH-UNIT', path: unit.path, subject: `unit ${unit.id} holds no file`, message: `is the path of unit ${unit.id} but holds no file`, instead: `fix the path of unit ${unit.id} in ${MANIFEST} or remove the unit` });
      }
    }
  }
  const sources = m.workspaces.filter((s) => ids.has(s.kind === 'tsconfig' ? 'ARCH-TSCONFIG' : 'ARCH-UNIT'));
  const discovered = await Promise.all(sources.map((s) => discoverMembers(ctx, s, files, roots)));
  /** @type {Set<string>} */
  const built = new Set();
  /** @type {Set<string>} */
  const unlisted = new Set();
  sources.forEach((source, i) => {
    const code = source.kind === 'tsconfig' ? 'ARCH-TSCONFIG' : 'ARCH-UNIT';
    const label = source.file ?? source.dir ?? source.glob ?? source.id;
    const { paths, findings, failed } = /** @type {Members} */ (discovered[i]);
    out.push(...findings);
    if (failed) {
      unlisted.add(source.id);
      return;
    }
    if (source.kind === 'tsconfig') {
      const solutionUnit = m.units.find((u) => source.file === `${u.path}/tsconfig.json`);
      if (solutionUnit && findings.length === 0) paths.push(solutionUnit.path);
      for (const p of paths) built.add(p);
    }
    for (const member of paths) {
      const unit = byPath.get(member);
      if (!unit) {
        const instead = member === '.' && (source.kind === 'pnpm' || source.kind === 'uv')
          ? `declare root of workspace ${source.id} as aggregator in ${MANIFEST}: a unit cannot be at the root of the repository`
          : `add a unit entry to ${MANIFEST}`;
        out.push({ guardrail: code, path: member, subject: `member of workspace ${source.id} without a unit`, message: `is a member of ${source.kind} ${label} without a unit`, instead });
      } else if (!(unit.member_of ?? []).includes(source.id)) {
        out.push({ guardrail: code, path: member, subject: `unit ${unit.id} does not list workspace ${source.id}`, message: `is a member of ${source.kind} ${label}, but unit ${unit.id} does not list "${source.id}" in member_of`, instead: `add "${source.id}" to member_of of unit ${unit.id} in ${MANIFEST}` });
      }
    }
    for (const unit of m.units) {
      if ((unit.member_of ?? []).includes(source.id) && !paths.includes(unit.path)) {
        out.push({ guardrail: code, path: unit.path, subject: `unit ${unit.id} is not a member of workspace ${source.id}`, message: `is unit ${unit.id}, which lists "${source.id}" in member_of, but ${label} does not include it`, instead: `add it to ${label}, or remove "${source.id}" from member_of of unit ${unit.id}` });
      }
    }
  });
  if (ids.has('ARCH-TSCONFIG')) {
    for (const unit of m.units) {
      if (listed.has(`${unit.path}/tsconfig.json`) && !built.has(unit.path) && !(unit.member_of ?? []).some((w) => unlisted.has(w))) {
        out.push({ guardrail: 'ARCH-TSCONFIG', path: unit.path, subject: `unit ${unit.id} holds a tsconfig.json that no solution builds`, message: 'holds tsconfig.json, but no declared TypeScript solution builds it', instead: `reference it from a solution declared in the workspaces of ${MANIFEST}` });
      }
    }
  }
  return out;
}

/**
 * The keys of a package's exports equal its unit's declared entrypoints. Export targets are not
 * resolved.
 * @param {string} root
 * @param {Architecture} m
 * @param {readonly string[]} files
 * @returns {RawFinding[]}
 */
function checkExports(root, m, files) {
  /** @type {RawFinding[]} */
  const out = [];
  const listed = new Set(files);
  for (const unit of m.units) {
    const declared = Object.keys(unit.entrypoints ?? {});
    const pkgPath = `${unit.path}/package.json`;
    const abs = join(root, pkgPath);
    if (!listed.has(pkgPath) || !isRegularFile(abs, root)) {
      if (declared.length > 0) {
        out.push({ guardrail: 'ARCH-EXPORTS', path: unit.path, subject: `unit ${unit.id} declares entrypoints without a package.json`, message: `declares entrypoints for unit ${unit.id} but has no package.json`, instead: `remove the entrypoints of unit ${unit.id} from ${MANIFEST}` });
      }
      continue;
    }
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch (err) {
      const e = /** @type {any} */ (err);
      throw toolError(`cannot read ${pkgPath} (${e && typeof e.code === 'string' ? e.code : e instanceof Error ? e.message : String(e)})`, `make ${pkgPath} readable`);
    }
    /** @type {unknown} */
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      out.push({ guardrail: 'ARCH-EXPORTS', path: pkgPath, subject: `package.json of unit ${unit.id} is not valid JSON`, message: 'is not valid JSON', instead: 'fix the JSON' });
      continue;
    }
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
      out.push({ guardrail: 'ARCH-EXPORTS', path: pkgPath, subject: `package.json of unit ${unit.id} is no JSON object`, message: 'is no JSON object', instead: 'make the package.json one JSON object' });
      continue;
    }
    const exportsField = /** @type {{ exports?: unknown }} */ (pkg).exports;
    const names = exportsField !== null && typeof exportsField === 'object' && !Array.isArray(exportsField) ? Object.keys(exportsField) : null;
    const keys = exportsField === undefined || exportsField === null || names?.length === 0 ? []
      : names === null || names.every((k) => !k.startsWith('.')) ? ['.']
        : names.filter((k) => k.startsWith('.'));
    for (const key of keys) {
      if (!declared.includes(key)) {
        const k = shown(key);
        out.push({ guardrail: 'ARCH-EXPORTS', path: pkgPath, subject: `export ${k} is not an entrypoint of unit ${unit.id}`, message: `exports ${k}, which is not an entrypoint of unit ${unit.id}`, instead: `add ${quoted(key)} to the entrypoints of unit ${unit.id} in ${MANIFEST}, or remove the export` });
      }
    }
    for (const key of declared) {
      if (!keys.includes(key)) {
        out.push({ guardrail: 'ARCH-EXPORTS', path: pkgPath, subject: `entrypoint ${key} of unit ${unit.id} is not exported`, message: `does not export ${key}, an entrypoint of unit ${unit.id}`, instead: `export ${key} from ${pkgPath}, or remove the entrypoint from ${MANIFEST}` });
      }
    }
  }
  return out;
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'units',
  fixtures: false,
  async check(ctx) {
    const ids = new Set(ctx.guardrails.map((g) => g.id).filter((id) => UNIT_IDS.includes(id)));
    if (ids.size === 0) return { findings: [], version: 'builtin', unknown: [] };
    const m = architectureOf(ctx, /** @type {string} */ ([...ids].sort()[0]));
    const roots = { root: realRoot(ctx.root), modelRoot: realRoot(ctx.model.root) };
    const files = await ctx.files();
    /** @type {RawFinding[]} */
    const findings = [];
    if (ids.has('ARCH-UNIT') || ids.has('ARCH-TSCONFIG')) findings.push(...await checkUnits(ctx, roots, m, files, ids));
    if (ids.has('ARCH-EXPORTS')) findings.push(...checkExports(roots.root, m, files));
    return { findings, version: 'builtin', unknown: [] };
  },
};
