import { afterEach } from 'node:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { PNPM_ENV, PNPM_LIST, PNPM_OPTIONS, UV_ARGS } from '../../src/checks/builtin/units.mjs';
import { listFiles } from '../../src/base/git.mjs';
import { discoverJourneys } from '../../src/checks/builtin/journeys.mjs';
import { mergeJourneys } from '../../src/kernel/impact.mjs';
import { LAYOUT, TODAY, tempDir } from './model-fixture.mjs';
import { archRepo, unit } from './repo-fixture.mjs';

export { TODAY };

/** The calls that a fake got without the options, the environment or the filter of the real calls. */
export const fakeProblems = /** @type {string[]} */ ([]);

afterEach(() => {
  const problems = fakeProblems.splice(0);
  if (problems.length) throw new Error(`a fake tool got a wrong call:\n${problems.join('\n')}`);
});

const UV_PYTHON_FIND = ['python', 'find', '--system', '--no-project', '--no-config', '--no-python-downloads'];

/**
 * Check a call of a fake against the calls that the code must make: pnpm with its options, an
 * empty store outside the repository, its environment, and the listing or a filter question; uv with
 * the listing of the workspace or the lookup of Python; the Python of uv isolated. A wrong call is
 * recorded (the test then fails) and thrown.
 * @param {string} root
 * @param {string[]} argv
 * @param {import('../../src/base/process.mjs').RunOptions} opts
 */
function checkCall(root, argv, opts) {
  /** @type {string[]} */
  const wrong = [];
  const program = argv[0];
  const has = (/** @type {readonly string[]} */ part) => argv.join('\u0000').includes(part.join('\u0000'));
  if (program === 'pnpm') {
    for (const option of PNPM_OPTIONS) if (!argv.includes(option)) wrong.push(`no ${option}`);
    const store = argv.find((a) => a.startsWith('--config.store-dir='))?.slice('--config.store-dir='.length);
    if (!store || !isAbsolute(store) || !relative(root, store).startsWith('..')) wrong.push('no empty store outside the repository');
    for (const [key, value] of Object.entries(PNPM_ENV)) if (opts.extraEnv?.[key] !== value) wrong.push(`no ${key}=${value} in the environment`);
    const f = argv.indexOf('--filter');
    if (f < 0) {
      if (!has(PNPM_LIST) || argv[argv.length - 1] !== PNPM_LIST[PNPM_LIST.length - 1]) wrong.push('no listing');
    } else if (!/^\.\.\.\{[^{}]+\}$/.test(argv[f + 1] ?? '') || !has(['ls', '-r']) || !has(['--depth', '-1', '--json'])) wrong.push('no filter question');
  } else if (program === 'uv' || program?.endsWith('/uv')) {
    if (!has(UV_ARGS) && !has(UV_PYTHON_FIND)) wrong.push('neither the listing of the workspace nor the lookup of Python');
  } else if (program === FAKE_PYTHON) {
    if (argv[1] !== '-I' || argv[2] !== '-c') wrong.push('no isolated Python');
  } else wrong.push('an unknown program');
  if (wrong.length) {
    const line = `${argv.join(' ')}: ${wrong.join(', ')}`;
    fakeProblems.push(line);
    throw new Error(line);
  }
}

const HEADINGS = ['Sub-features', 'How to get to it', 'Driving it', 'Gotchas'].map((h) => `## ${h}\n\nEvidence here.`).join('\n\n');

/**
 * @param {string[]} covers
 * @param {string} [fields] more front matter lines, each ending with a line break
 * @returns {string} an active journey file with the script prove
 */
export function page(covers, fields = '') {
  return `---\ncovers: ${JSON.stringify(covers)}\nstatus: active\nhermetic: prove\nlive: none\n${fields}---\n\n${HEADINGS}\n`;
}

/**
 * @typedef {ReturnType<typeof archRepo> & { files: Record<string, string>, dir: string }} ImpactRepo
 */

/**
 * A committed repository with an architecture in which journeys are active: a store `cache` owned
 * by unit-lib-b and written by the zone of pkg-a; the journeys first (pkg-a), second (lib-b and
 * the store) and third (planned, tools/app); the scripts prove (appends a line to proof.log) and
 * broken (exits 7). Only the pnpm and uv workspaces named in `workspaces` stay (none by default),
 * so that a selection starts no workspace tool unless the test asks for one.
 * @param {{ dir?: string, edit?: (m: any) => void, workspaces?: string[] }} [opts] dir: the journey directory
 * @returns {ImpactRepo}
 */
export function impactRepo(opts = {}) {
  const dir = opts.dir ?? 'journeys';
  /** @type {Record<string, string>} */
  const files = {};
  const repo = archRepo((m) => {
    const arch = m.architecture;
    arch.journeys = { ...arch.journeys, dir, status: 'active', test_files: ['**/*.spec'], hermetic_tests: { prove: ['**/*.spec'], broken: ['pylibs/**/*.spec'] } };
    arch.stores = [{ id: 'cache', kind: 'sqlite-file', owner: { unit: 'unit-lib-b', file: 'pylibs/lib-b/pyproject.toml' }, schema: ['pylibs/lib-b/pyproject.toml'], writers: ['zone-pkg-a-entry'], why: 'a shared file', decided_by: LAYOUT }];
    Object.assign(m.files, {
      'packages/pkg-a/checks/pkg-a.spec': '',
      'pylibs/lib-b/checks/lib-b.spec': '',
      'package.json': `${JSON.stringify({ name: 'fixture-root', private: true, scripts: { prove: 'node proof.cjs', broken: 'node -e "process.exit(7)"', 'prove:live': 'node proof.cjs' }, journeyPolicy: { hermetic: ['prove', 'broken'] } })}\n`,
      'proof.cjs': "require('node:fs').appendFileSync('proof.log', 'ran\\n');\n",
      [`${dir}/first.md`]: page(['packages/pkg-a/**'], 'units: ["unit-pkg-a"]\n'),
      [`${dir}/second.md`]: page(['pylibs/**'], 'units: ["unit-lib-b"]\nstores: ["cache"]\n'),
      [`${dir}/third.md`]: page(['tools/app/**'], 'units: ["unit-app"]\n').replace('active', 'planned').replace('hermetic: prove', 'hermetic: broken'),
      [`${dir}/README.md`]: '# index\n',
    });
    if (opts.edit) opts.edit(m);
    const keep = new Set(opts.workspaces ?? []);
    arch.workspaces = arch.workspaces.filter((/** @type {any} */ w) => (w.kind !== 'pnpm' && w.kind !== 'uv') || keep.has(w.id));
    const ids = new Set(arch.workspaces.map((/** @type {any} */ w) => w.id));
    for (const u of arch.units) {
      if (!u.member_of) continue;
      u.member_of = u.member_of.filter((/** @type {string} */ id) => ids.has(id));
      if (!u.member_of.length) delete u.member_of;
    }
    Object.assign(files, m.files);
  });
  return { ...repo, files, dir };
}

/**
 * The declarations of the work tree of a repository, read without the impact selection.
 * @param {{ root: string, arch: any }} repo
 * @returns {Promise<{ sides: any[], journeys: import('../../src/kernel/impact.mjs').Declared[] }>}
 */
export async function declarations(repo) {
  const files = await listFiles(repo.root);
  return { sides: [repo.arch], journeys: mergeJourneys([discoverJourneys(repo.root, repo.arch, files)]) };
}

/**
 * @param {string} id
 * @param {string[]} units
 * @param {string[]} [consumes]
 * @returns {import('../../src/kernel/impact.mjs').Declared} a journey that covers docs/decisions.md
 */
export function stub(id, units, consumes = []) {
  return { id, units, consumes, file: `journeys/${id}.md`, covers: ['docs/decisions.md'], stores: [], zones: [], status: 'active', hermetic: ['prove'] };
}

/**
 * Add pnpm and uv units with dependencies on the units of the fixture: middle depends on pkg-a,
 * last on middle; lib-two on lib-b, three on lib-two.
 * @param {any} m the model spec of archRepo
 */
export function addDependents(m) {
  /** @param {string} id @param {string} path @param {string} source @param {Record<string, any>} extra */
  const add = (id, path, source, extra) => m.architecture.units.push(unit(id, path, { member_of: [source], ...extra }));
  add('unit-middle', 'packages/middle', 'pnpm', { language: 'ts' });
  add('unit-last', 'packages/last', 'pnpm', { language: 'ts' });
  add('unit-py2', 'pylibs/two', 'uv', { kind: 'python-package', language: 'py' });
  add('unit-py3', 'pylibs/three', 'uv', { kind: 'python-package', language: 'py' });
  m.architecture.units.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  Object.assign(m.files, {
    'packages/middle/package.json': `${JSON.stringify({ name: 'middle', devDependencies: { 'pkg-a': 'workspace:*' } })}\n`,
    'packages/last/package.json': `${JSON.stringify({ name: 'last', dependencies: { middle: 'workspace:*' } })}\n`,
    'pylibs/two/pyproject.toml': '[project]\nname="lib-two"\nversion="0"\ndependencies=["lib-b>=0"]\n',
    'pylibs/three/pyproject.toml': '[project]\nname="three"\nversion="0"\n[project.optional-dependencies]\nchecks=["Lib_Two[test] ; python_version > \'3\'"]\n',
  });
}

/**
 * A directory with a program `git` that records each start in `marker` and fails, for a PATH on
 * which git must not run.
 * @returns {{ dir: string, marker: string, path: string }} path: the PATH with the directory first
 */
export function trapGit() {
  const dir = tempDir('square2-impact-trap-');
  const marker = join(dir, 'started');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh\necho started >> '${marker}'\nexit 1\n`);
  chmodSync(join(dir, 'bin', 'git'), 0o755);
  return { dir, marker, path: [join(dir, 'bin'), process.env.PATH ?? ''].join(delimiter) };
}

/**
 * @typedef {import('../../src/base/process.mjs').RunResult} RunResult
 * @typedef {import('../../src/base/process.mjs').Run} Run
 */

/**
 * @param {string} stdout
 * @returns {RunResult}
 */
export function ok(stdout = '') {
  return { code: 0, signal: null, stdout, stderr: '' };
}

/**
 * A runner that plays pnpm: the listing gives the directory of the workspace and `members`;
 * a question for the dependents of a target gives what `filter` returns (repository paths, a result
 * or an error to throw). Every other program is refused.
 * @param {string} root the real path of the repository
 * @param {string[]} members
 * @param {(target: string) => string[] | RunResult | Error} [filter]
 * @param {string[][]} [calls]
 * @returns {Run}
 */
export function fakePnpm(root, members, filter = (target) => [target], calls = []) {
  return async (argv, opts) => {
    calls.push([...argv]);
    if (argv[0] !== 'pnpm') throw new Error(`fakePnpm does not play ${argv[0]}`);
    checkCall(root, argv, opts);
    const rows = (/** @type {string[]} */ paths) => ok(JSON.stringify(paths.map((p) => ({ path: p === '.' ? root : join(root, p) }))));
    const at = argv.indexOf('--filter');
    if (at < 0) return ok(JSON.stringify([opts.cwd, ...members.map((p) => join(root, p))].map((path) => ({ path }))));
    const spec = /** @type {string} */ (argv[at + 1]);
    const target = relative(root, join(opts.cwd, spec.slice(4, -1))).split('\\').join('/') || '.';
    const answer = filter(target);
    if (answer instanceof Error) throw answer;
    return Array.isArray(answer) ? rows(answer) : answer;
  };
}

/**
 * @param {string} code
 * @returns {Error} an error of the operating system as a program that cannot be started gives it
 */
export function spawnError(code = 'ENOENT') {
  const errno = -(/** @type {Record<string, number>} */ (osConstants.errno)[code] ?? 2);
  return Object.assign(new Error(`spawn ${code}`), { code, errno, syscall: 'spawn' });
}

/**
 * Remove the pnpm and uv workspaces of an architecture spec and their names from member_of.
 * @param {any} arch
 */
export function withoutToolWorkspaces(arch) {
  arch.workspaces = arch.workspaces.filter((/** @type {any} */ w) => w.kind !== 'pnpm' && w.kind !== 'uv');
  for (const u of arch.units) {
    if (!u.member_of) continue;
    u.member_of = u.member_of.filter((/** @type {string} */ id) => arch.workspaces.some((/** @type {any} */ w) => w.id === id));
    if (!u.member_of.length) delete u.member_of;
  }
}

export const FAKE_PYTHON = '/fake/bin/python3';

/**
 * @typedef {{ members: string[], deps?: Record<string, string[]> }} FakePnpmWorkspace deps: member path to the member paths it depends on
 * @typedef {{ members: string[], packages: Array<{ path: string, name: string, dependencies: string[] }> }} FakeUvWorkspace
 */

/**
 * A runner that plays pnpm and uv (with its Python) for workspaces given by their directory: the
 * listings give the directory and the members, a pnpm question for the dependents gives the target
 * and every member that depends on it through `deps`, the Python of uv prints `packages` of the
 * members it is given. Every other program is refused.
 * @param {string} root the real path of the repository
 * @param {{ pnpm?: Record<string, FakePnpmWorkspace>, uv?: Record<string, FakeUvWorkspace> }} spec
 * @param {string[][]} [calls]
 * @returns {Run}
 */
export function fakeTools(root, spec, calls = []) {
  return async (argv, opts) => {
    calls.push([...argv]);
    checkCall(root, argv, opts);
    const at = relative(root, opts.cwd).split('\\').join('/') || '.';
    const program = /** @type {string} */ (argv[0]);
    if (program === 'pnpm') {
      const ws = spec.pnpm?.[at];
      if (!ws) throw new Error(`no fake pnpm workspace at ${at}`);
      const f = argv.indexOf('--filter');
      const rows = (/** @type {string[]} */ abs) => ok(JSON.stringify(abs.map((path) => ({ path }))));
      if (f < 0) return rows([opts.cwd, ...ws.members.map((p) => join(root, p))]);
      const target = relative(root, join(opts.cwd, /** @type {string} */ (argv[f + 1]).slice(4, -1))).split('\\').join('/') || '.';
      const reached = new Set([target]);
      for (let grew = true; grew;) {
        grew = false;
        for (const [member, deps] of Object.entries(ws.deps ?? {})) {
          if (!reached.has(member) && deps.some((d) => reached.has(d))) {
            reached.add(member);
            grew = true;
          }
        }
      }
      return rows([...reached].map((p) => (p === '.' ? root : join(root, p))));
    }
    if (program === 'uv' && argv.includes('workspace')) {
      const ws = spec.uv?.[at];
      if (!ws) throw new Error(`no fake uv workspace at ${at}`);
      return ok(`${[opts.cwd, ...ws.members.map((p) => join(root, p))].join('\n')}\n`);
    }
    if (program === 'uv' && argv.includes('find')) return ok(`${FAKE_PYTHON}\n`);
    if (program === FAKE_PYTHON) {
      const members = new Set(argv.slice(4));
      const packages = Object.values(spec.uv ?? {}).flatMap((w) => w.packages).filter((p) => members.has(p.path));
      return ok(JSON.stringify(packages));
    }
    throw new Error(`fakeTools does not play ${program}`);
  };
}
