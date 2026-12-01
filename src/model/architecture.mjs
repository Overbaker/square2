import { posix } from 'node:path';
import { compareStrings } from '../base/canonical-json.mjs';
import { globProblem, isPattern, matchAny, matchGlob } from '../base/glob.mjs';

/**
 * @typedef {{ why: string, decided_by?: string, failure_commit?: string }} Provenance
 * @typedef {Provenance & { id: string, kind: 'directories' | 'pnpm' | 'tsconfig' | 'uv', root?: 'aggregator' | 'unit', dir?: string, file?: string, glob?: string }} Workspace
 * @typedef {Provenance & { id: string, may_import: string[] }} Layer
 * @typedef {Provenance & { id: string, path: string, kind: string, layer: string, language: string, runtime: string, member_of?: string[], entrypoints?: Record<string, string>, tests?: string[] }} Unit
 * @typedef {Provenance & { id: string, unit: string, role: string, paths: string[] }} Zone
 * @typedef {Provenance & { id: string, extension?: Record<string, unknown> }} Edge
 * @typedef {Provenance & { source: string, owner?: string, forbid: Edge[], observe?: Edge[] }} Edges
 * @typedef {Provenance & { id: string, kind: string, owner: { unit: string, file: string }, schema: string[], writers: string[] }} Store
 * @typedef {Provenance & { id: string, sources: string[], prepare?: string[], generator: { argv: string[], timeout_s?: number }, outputs: string[], after?: string[], inputs?: 'checkout' | 'out' }} Registry
 * @typedef {Provenance & { id: string, dir: string, pattern: string, exclude?: string[], prefix_pattern?: string, unique_prefix?: number, strict?: boolean, append_only?: boolean, feeds: string }} Reserved
 * @typedef {Provenance & { dir: string, pattern: string, status: 'active' | 'planned', test_files?: string[], hermetic_tests?: Record<string, string[]> }} Journeys
 * @typedef {Provenance & { id: string, who: string, review_required: string[] }} Owner
 * @typedef {{ kind: string, files: string[], regex: string }} HeaderPattern
 */

/**
 * @typedef {object} Architecture
 * @property {string} [$schema]
 * @property {2} schema_version
 * @property {Workspace[]} workspaces
 * @property {Layer[]} layers
 * @property {Unit[]} units
 * @property {Zone[]} zones
 * @property {Edges} edges
 * @property {Store[]} stores
 * @property {Registry[]} registries
 * @property {Reserved[]} reserved
 * @property {Journeys} journeys
 * @property {Owner[]} owners
 * @property {Provenance & { lines: number, patterns: HeaderPattern[], names: string[], prospective?: string[], exclude: string[], block_begin: string, block_end: string }} generated_marker
 */

/**
 * @typedef {object} PolicyGlobs
 * @property {string[]} [protected]
 * @property {string[]} [anchors]
 * @property {string[]} [watched]
 * @property {string | null} [enforcement_file]
 * @property {string | null} [vendored_path]
 * @property {Record<string, { config?: string }>} [engines]
 */

const LISTS = /** @type {const} */ (['layers', 'owners', 'registries', 'reserved', 'stores', 'units', 'workspaces', 'zones']);

/**
 * @param {string} path
 * @returns {string} POSIX, without a leading `./`
 */
export function normalizePath(path) {
  return posix.normalize(path.split('\\').join('/')).replace(/^\.\//, '');
}

/**
 * The most specific unit that contains a path: with nested units, the innermost.
 * @template {{ path: string }} U
 * @param {readonly U[]} units
 * @param {string} path
 * @returns {U | undefined}
 */
export function unitOf(units, path) {
  return units.filter((u) => path === u.path || path.startsWith(`${u.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * Registries in generation order: every registry after the ones it reads, ties by id.
 * @template {{ id: string, after?: string[] }} R
 * @param {readonly R[]} registries
 * @returns {R[]}
 */
export function generationOrder(registries) {
  const known = new Set(registries.map((r) => r.id));
  /** @type {R[]} */
  const order = [];
  const done = new Set();
  const pending = [...registries].sort((a, b) => compareStrings(a.id, b.id));
  while (order.length < pending.length) {
    const next = pending.find((r) => !done.has(r.id) && (r.after ?? []).every((d) => done.has(d) || !known.has(d)));
    if (!next) throw new Error('registries form a cycle through "after"');
    order.push(next);
    done.add(next.id);
  }
  return order;
}

/**
 * @param {readonly string[]} files
 * @returns {Set<string>} every directory that holds a listed file, at any depth
 */
export function directoriesOf(files) {
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.' && !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  }
  return dirs;
}

/** @param {Architecture} m @returns {Array<[string, string]>} */
function testGlobs(m) {
  /** @type {Array<[string, string]>} */
  const globs = [];
  for (const u of m.units) for (const g of u.tests ?? []) globs.push([`units/${u.id} tests`, g]);
  for (const g of m.journeys.test_files ?? []) globs.push(['journeys/test_files', g]);
  for (const [script, tests] of Object.entries(m.journeys.hermetic_tests ?? {})) {
    for (const g of tests) globs.push([`journeys/hermetic_tests/${script}`, g]);
  }
  return globs;
}

/**
 * @param {Architecture} m
 * @returns {string[]} the globs of generated_marker that select files: the files of its patterns and its names
 */
function markerSelectors(m) {
  return [...m.generated_marker.patterns.flatMap((p) => p.files), ...m.generated_marker.names];
}

/**
 * Every glob of the architecture with the field it sits in.
 * @param {Architecture} m
 * @returns {Array<[string, string]>}
 */
function globFields(m) {
  /** @type {Array<[string, string]>} */
  const out = [...testGlobs(m)];
  /** @param {string} field @param {readonly string[]} globs */
  const add = (field, globs) => { for (const g of globs) out.push([field, g]); };
  for (const w of m.workspaces) if (w.glob) add(`workspaces/${w.id} glob`, [w.glob]);
  for (const z of m.zones) add(`zones/${z.id} paths`, z.paths);
  for (const s of m.stores) add(`stores/${s.id} schema`, s.schema);
  for (const r of m.registries) {
    add(`registries/${r.id} sources`, r.sources);
    add(`registries/${r.id} outputs`, r.outputs);
  }
  for (const o of m.owners) add(`owners/${o.id} review_required`, o.review_required);
  for (const p of m.generated_marker.patterns) add(`generated_marker/patterns ${p.kind} files`, p.files);
  add('generated_marker names', m.generated_marker.names);
  add('generated_marker exclude', m.generated_marker.exclude);
  add('generated_marker prospective', m.generated_marker.prospective ?? []);
  add('journeys pattern', [m.journeys.pattern]);
  return out;
}

/**
 * Globs that do not compile and regular expressions that are invalid. When any exists the
 * other checks are not run.
 * @param {Architecture} m
 * @returns {string[]}
 */
function compileProblems(m) {
  /** @type {string[]} */
  const out = [];
  for (const [field, glob] of globFields(m)) {
    const problem = globProblem(glob);
    if (problem) out.push(`${field} glob "${glob}" is malformed: ${problem}`);
  }
  for (const [what, source] of [
    ...m.reserved.map((r) => [`reserved/${r.id} pattern`, r.pattern]),
    ...m.reserved.filter((r) => r.prefix_pattern).map((r) => [`reserved/${r.id} prefix_pattern`, r.prefix_pattern]),
    ...m.generated_marker.patterns.map((p) => [`generated_marker/patterns ${p.kind}`, p.regex]),
  ]) {
    try {
      new RegExp(/** @type {string} */ (source), 'i');
    } catch (err) {
      out.push(`${what} is not a valid regular expression (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return out;
}

/**
 * References between entries, unique ids, store owners, workspace roots, registry ordering and
 * output ownership, and the guardrails that edges name. `files` and `tracked` may be empty when
 * no work tree is at hand; the checks that need them then find nothing.
 * @param {Architecture} m
 * @param {{ files: readonly string[], tracked: readonly string[], guardrails: ReadonlyArray<{ id: string, state: string }> }} ctx
 * @returns {string[]}
 */
export function structureProblems(m, { files, tracked, guardrails }) {
  const compiled = compileProblems(m);
  if (compiled.length > 0) return compiled;
  /** @type {string[]} */
  const out = [];
  /** @param {string} message */
  const fail = (message) => out.push(message);
  const lists = { ...Object.fromEntries(LISTS.map((key) => [key, m[key]])), 'edges/forbid': m.edges.forbid, ...(m.edges.observe ? { 'edges/observe': m.edges.observe } : {}) };
  for (const [name, entries] of Object.entries(lists)) {
    /** @type {Set<string>} */
    const seen = new Set();
    for (const e of /** @type {Array<{ id: string }>} */ (entries)) {
      if (seen.has(e.id)) fail(`${name}/${e.id} is declared twice`);
      seen.add(e.id);
    }
  }
  const forbidden = new Set(m.edges.forbid.map((e) => e.id));
  for (const e of m.edges.observe ?? []) if (forbidden.has(e.id)) fail(`edges/observe/${e.id} is also declared in edges/forbid`);
  const states = new Map(guardrails.map((g) => [g.id, g.state]));
  for (const e of m.edges.forbid) {
    const state = states.get(e.id);
    if (state !== 'enforce') fail(`edges/forbid/${e.id} ${state === undefined ? 'names no guardrail' : `names a guardrail in ${state}, not in enforce`}`);
  }
  for (const w of m.workspaces) {
    if ((w.kind === 'pnpm' || w.kind === 'uv') && w.root === undefined) fail(`workspaces/${w.id} is of kind ${w.kind} and does not declare root (aggregator or unit)`);
    if (w.kind !== 'pnpm' && w.kind !== 'uv' && w.root !== undefined) fail(`workspaces/${w.id} is of kind ${w.kind}, and only a workspace of kind pnpm or uv declares root`);
  }
  /** @param {Array<{ id: string }>} list */
  const ids = (list) => new Set(list.map((e) => e.id));
  const layers = ids(m.layers);
  const workspaces = ids(m.workspaces);
  const registries = ids(m.registries);
  const units = new Map(m.units.map((u) => [u.id, u]));
  const zones = new Map(m.zones.map((z) => [z.id, z]));
  for (const l of m.layers) for (const t of l.may_import) if (!layers.has(t)) fail(`layers/${l.id} may_import names unknown layer ${t}`);
  /** @type {Map<string, string>} */
  const paths = new Map();
  for (const u of m.units) {
    if (!layers.has(u.layer)) fail(`units/${u.id} names unknown layer ${u.layer}`);
    for (const w of u.member_of ?? []) if (!workspaces.has(w)) fail(`units/${u.id} member_of names unknown workspace ${w}`);
    for (const [sub, z] of Object.entries(u.entrypoints ?? {})) if (zones.get(z)?.unit !== u.id) fail(`units/${u.id} entrypoint ${sub} names zone ${z}, which is no zone of the unit`);
    const other = paths.get(u.path);
    if (other !== undefined) fail(`units/${u.id} has the same path as units/${other} (${u.path})`);
    paths.set(u.path, u.id);
  }
  for (const z of m.zones) {
    if (!units.has(z.unit)) {
      fail(`zones/${z.id} names unknown unit ${z.unit}`);
      continue;
    }
    const stray = files.find((f) => matchAny(f, z.paths) && unitOf(m.units, f)?.id !== z.unit);
    if (stray) fail(`zones/${z.id} matches ${stray}, which lies outside unit ${z.unit} (its unit is ${unitOf(m.units, stray)?.id ?? 'none'})`);
  }
  for (const s of m.stores) {
    const holder = unitOf(m.units, s.owner.file)?.id;
    if (!units.has(s.owner.unit)) fail(`stores/${s.id} owner names unknown unit ${s.owner.unit}`);
    else if (holder !== s.owner.unit) fail(`stores/${s.id} owner file ${s.owner.file} lies outside its owner unit ${s.owner.unit} (its unit is ${holder ?? 'none'})`);
    for (const w of s.writers) if (!zones.has(w)) fail(`stores/${s.id} writer names unknown zone ${w}`);
  }
  for (const r of m.registries) {
    if (!r.generator.argv.some((a) => a.includes('{out}'))) fail(`registries/${r.id} generator has no {out} argument, so check cannot regenerate it outside the checkout`);
    if ((r.prepare ?? []).some((a) => a.includes('{out}'))) fail(`registries/${r.id} prepare has an {out} argument, but a prepare command runs in the checkout before any output directory exists and may write ignored paths only`);
    for (const d of r.after ?? []) if (!registries.has(d)) fail(`registries/${r.id} after names unknown registry ${d}`);
    if ((r.after ?? []).length > 0 && r.inputs === undefined) fail(`registries/${r.id} has "after" but does not say where it reads those outputs`);
  }
  const selectors = markerSelectors(m);
  for (const g of m.generated_marker.prospective ?? []) if (!selectors.includes(g)) fail(`generated_marker prospective "${g}" is no glob of the patterns files or names`);
  try {
    generationOrder(m.registries);
  } catch {
    fail('registries form a cycle through "after"');
  }
  m.registries.forEach((a, i) => m.registries.slice(i + 1).forEach((b) => {
    const both = tracked.filter((p) => matchAny(p, a.outputs) && matchAny(p, b.outputs));
    const same = a.outputs.find((g) => b.outputs.includes(g));
    if (same || both.length > 0) fail(`registries ${a.id} and ${b.id} both claim ${same ? `the output glob ${same}` : `${both.length} tracked file(s), first ${both[0]}`}`);
  }));
  return out;
}

/**
 * Every file glob and path of the architecture and of the policy matches a listed file; a
 * directory field needs a listed file below it. Registry outputs are judged after generation, and
 * prospective selectors of generated_marker may match nothing. An architecture whose globs or
 * patterns do not compile is left to structureProblems, and a glob that does not compile is
 * skipped: readModelTexts reports it.
 * @param {Architecture | null} m
 * @param {PolicyGlobs} policy
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function globProblems(m, policy, files) {
  /** @type {string[]} */
  const out = [];
  const listed = new Set(files);
  /** @param {string} where @param {string} what */
  const dead = (where, what) => out.push(`${where} "${what}" matches no file`);
  /** @param {string} where @param {string} glob */
  const needFile = (where, glob) => {
    if (globProblem(glob) !== null) return;
    if (!(isPattern(glob) ? files.some((f) => matchGlob(f, glob)) : listed.has(glob))) dead(where, glob);
  };
  /** @param {string} where @param {string} path */
  const needListed = (where, path) => {
    if (!listed.has(path)) dead(where, path);
  };
  for (const g of policy.protected ?? []) needFile('policy protected', g);
  for (const g of policy.anchors ?? []) needFile('policy anchors', g);
  for (const w of policy.watched ?? []) needListed('policy watched', w.slice(0, w.indexOf('#')));
  if (typeof policy.enforcement_file === 'string') needListed('policy enforcement_file', policy.enforcement_file);
  for (const [name, settings] of Object.entries(policy.engines ?? {})) {
    if (typeof settings?.config === 'string') needListed(`policy engines/${name} config`, settings.config);
  }
  if (typeof policy.vendored_path === 'string') {
    const dir = policy.vendored_path;
    if (!files.some((f) => f.startsWith(`${dir}/`))) dead('policy vendored_path', dir);
  }
  if (m === null || compileProblems(m).length > 0) return out;
  const dirs = directoriesOf(files);
  for (const w of m.workspaces) {
    if (w.file) needFile(`workspaces/${w.id} file`, w.file);
    if (w.dir && w.dir !== '.' && !dirs.has(w.dir)) dead(`workspaces/${w.id} dir`, w.dir);
    if (w.glob && ![...dirs].some((d) => matchGlob(d, /** @type {string} */ (w.glob)))) dead(`workspaces/${w.id} glob`, w.glob);
  }
  for (const [field, glob] of testGlobs(m)) needFile(field, glob);
  for (const z of m.zones) for (const g of z.paths) needFile(`zones/${z.id} paths`, g);
  for (const s of m.stores) {
    needFile(`stores/${s.id} owner file`, s.owner.file);
    for (const g of s.schema) needFile(`stores/${s.id} schema`, g);
  }
  for (const r of m.registries) for (const g of r.sources) needFile(`registries/${r.id} sources`, g);
  for (const r of m.reserved) {
    const names = files.filter((f) => posix.dirname(f) === r.dir).map((f) => posix.basename(f));
    const re = new RegExp(r.pattern);
    if (!names.some((n) => re.test(n) && !(r.exclude ?? []).includes(n))) dead(`reserved/${r.id} pattern ${r.pattern} in`, r.dir);
    for (const n of r.exclude ?? []) if (!names.includes(n)) dead(`reserved/${r.id} exclude`, n);
  }
  if (m.journeys.status !== 'planned') needFile('journeys', `${m.journeys.dir}/${m.journeys.pattern}`);
  for (const o of m.owners) for (const g of o.review_required) needFile(`owners/${o.id} review_required`, g);
  needFile('edges source', m.edges.source);
  for (const g of m.generated_marker.exclude) needFile('generated_marker exclude', g);
  const prospective = m.generated_marker.prospective ?? [];
  for (const g of markerSelectors(m)) if (!prospective.includes(g)) needFile('generated_marker selector', g);
  return out;
}

/**
 * Every entry of the architecture that carries provenance, with where it sits.
 * @param {Architecture} m
 * @returns {Array<[string, Provenance]>}
 */
export function provenanceEntries(m) {
  return [
    ...LISTS.flatMap((l) => /** @type {Array<Provenance & { id: string }>} */ (m[l]).map((e) => /** @type {[string, Provenance]} */ ([`${l}/${e.id}`, e]))),
    ...m.edges.forbid.map((e) => /** @type {[string, Provenance]} */ ([`edges/forbid/${e.id}`, e])),
    ...(m.edges.observe ?? []).map((e) => /** @type {[string, Provenance]} */ ([`edges/observe/${e.id}`, e])),
    ...(/** @type {const} */ (['edges', 'journeys', 'generated_marker'])).map((k) => /** @type {[string, Provenance]} */ ([k, m[k]])),
  ];
}
