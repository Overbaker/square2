import { posix } from 'node:path';
import { compareStrings } from '../base/canonical-json.mjs';
import { ToolError, escapeLine } from '../base/diagnostics.mjs';
import { matchAny, matchGlob } from '../base/glob.mjs';
import { normalizePath, unitOf } from '../model/architecture.mjs';
import { runs } from '../model/guardrails.mjs';
import { BUILTIN_CHECKS, UNPLANNED_BUILTIN, checkNameOf } from '../checks/index.mjs';
import { excludesOf, ruleSelector } from '../checks/engine-util.mjs';

/** @typedef {import('../model/load.mjs').Model} Model */
/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */

/**
 * @typedef {object} PathExplanation
 * @property {string} path
 * @property {{ id: string, kind: string, layer: string, runtime: string, language: string, path: string, why: string, may_import: string[] | null } | null} unit
 * @property {Array<{ id: string, role: string, unit: string, why: string }>} zones
 * @property {Array<{ id: string, kind: string, as: 'owner' | 'schema' }>} stores
 * @property {Array<{ id: string, as: 'output' | 'source' }>} registries
 * @property {Array<{ id: string, dir: string, pattern: string, feeds: string, excluded: boolean }>} reserved
 * @property {{ status: string, journey: boolean } | null} journeys
 * @property {Array<{ id: string, who: string, why: string }>} owners
 * @property {Array<{ id: string, state: string, law: string }>} guardrails
 */

/**
 * @typedef {object} GuardrailExplanation
 * @property {string} id
 * @property {string} kind
 * @property {string} state
 * @property {string} law
 * @property {Guardrail['proof']} proof
 * @property {string | null} instead
 * @property {string | null} check the engine, the built-in check or the external runner
 * @property {boolean} planned whether check runs it
 */

const UNSAFE = /[\p{Cc}\u2028\u2029\p{Bidi_Control}]/u;

/**
 * @param {string} path
 * @returns {string} the repository-relative POSIX path
 */
function repoPath(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new ToolError('S2-USAGE', 'explain needs a path', 'name a repository-relative path');
  if (UNSAFE.test(path)) throw new ToolError('S2-USAGE', `the path ${JSON.stringify(path)} holds a control character or a character that changes the text direction`, 'name the path without such characters');
  const p = normalizePath(path);
  if (p === '..' || p.startsWith('../') || posix.isAbsolute(p) || /^[A-Za-z]:/.test(p)) {
    throw new ToolError('S2-USAGE', `the path ${JSON.stringify(path)} is outside the repository`, 'name a path relative to the repository root');
  }
  return p === '' ? '.' : p;
}

/**
 * @param {string} name
 * @param {string} pattern
 * @returns {boolean}
 */
function nameMatches(name, pattern) {
  try {
    return new RegExp(pattern).test(name);
  } catch {
    return false;
  }
}

/**
 * @param {Model} model
 * @returns {string}
 */
function generateCommand(model) {
  return String(model.policy?.commands?.generate ?? 'square2 generate');
}

/**
 * What the model says about one path: unit, layer, zones, stores, registries, reserved entries,
 * journeys, owners and the guardrails whose scope covers it. It reads no file.
 * @param {Model} model
 * @param {string} path repository-relative
 * @returns {{ explanation: PathExplanation, lines: string[] }}
 */
export function explain(model, path) {
  const p = repoPath(path);
  const m = model.architecture;
  const found = m ? unitOf(m.units, p) : undefined;
  const layer = found && m ? m.layers.find((l) => l.id === found.layer) : undefined;
  /** @type {PathExplanation} */
  const e = {
    path: p,
    unit: found
      ? { id: found.id, kind: found.kind, layer: found.layer, runtime: found.runtime, language: found.language, path: found.path, why: found.why, may_import: layer ? [...layer.may_import] : null }
      : null,
    zones: m ? m.zones.filter((z) => matchAny(p, z.paths)).map((z) => ({ id: z.id, role: z.role, unit: z.unit, why: z.why })) : [],
    stores: m
      ? m.stores.flatMap((s) => [
        ...(p === s.owner.file ? [{ id: s.id, kind: s.kind, as: /** @type {const} */ ('owner') }] : []),
        ...(matchAny(p, s.schema) ? [{ id: s.id, kind: s.kind, as: /** @type {const} */ ('schema') }] : []),
      ])
      : [],
    registries: m
      ? m.registries.flatMap((r) => [
        ...(matchAny(p, r.outputs) ? [{ id: r.id, as: /** @type {const} */ ('output') }] : []),
        ...(matchAny(p, r.sources) ? [{ id: r.id, as: /** @type {const} */ ('source') }] : []),
      ])
      : [],
    reserved: m
      ? m.reserved
        .filter((r) => posix.dirname(p) === r.dir && nameMatches(posix.basename(p), r.pattern))
        .map((r) => ({ id: r.id, dir: r.dir, pattern: r.pattern, feeds: r.feeds, excluded: (r.exclude ?? []).includes(posix.basename(p)) }))
      : [],
    journeys: m && p.startsWith(`${m.journeys.dir}/`) ? { status: m.journeys.status, journey: matchGlob(posix.basename(p), m.journeys.pattern) } : null,
    owners: m ? m.owners.filter((o) => matchAny(p, o.review_required)).map((o) => ({ id: o.id, who: o.who, why: o.why })) : [],
    guardrails: coveringGuardrails(model, p),
  };
  return { explanation: e, lines: pathLines(e, generateCommand(model)) };
}

/**
 * @param {Model} model
 * @param {string} path
 * @returns {Array<{ id: string, state: string, law: string }>} sorted by id
 */
function coveringGuardrails(model, path) {
  const excludes = excludesOf(model);
  return model.guardrails
    .filter((g) => g.scope !== undefined && g.scope.length > 0 && ruleSelector(g, excludes)(path))
    .map((g) => ({ id: g.id, state: g.state, law: g.law }))
    .sort((a, b) => compareStrings(a.id, b.id));
}

/**
 * @param {PathExplanation} e
 * @param {string} generate
 * @returns {string[]}
 */
function pathLines(e, generate) {
  const lines = [`path ${e.path}`];
  if (e.unit) {
    const u = e.unit;
    lines.push(`unit ${u.id} (${u.kind}, layer ${u.layer}, runtime ${u.runtime}, language ${u.language}) at ${u.path}`, `  ${u.why}`);
    if (u.may_import) lines.push(`  layer ${u.layer} may import: ${u.may_import.join(', ') || 'nothing else'}`);
  } else {
    lines.push('unit none (no unit of the architecture contains this path)');
  }
  for (const z of e.zones) lines.push(`zone ${z.id} (role ${z.role}, unit ${z.unit}): ${z.why}`);
  for (const r of e.registries) {
    lines.push(r.as === 'output'
      ? `output of registry ${r.id}: regenerated, not edited (run ${generate})`
      : `source of registry ${r.id}: after a change run ${generate}`);
  }
  for (const s of e.stores) lines.push(`${s.as} of store ${s.id} (${s.kind})`);
  for (const r of e.reserved) {
    lines.push(r.excluded ? `excluded from reserved file ${r.id} (${r.dir})` : `reserved file ${r.id} (${r.pattern} in ${r.dir}): feeds ${r.feeds}`);
  }
  if (e.journeys) lines.push(`journeys location (${e.journeys.status}): ${e.journeys.journey ? 'a journey file' : 'not a journey file name'}`);
  for (const o of e.owners) lines.push(`review required by owner ${o.id} (${o.who}): ${o.why}`);
  if (e.guardrails.length === 0) lines.push('guardrails none (no guardrail scope covers this path)');
  for (const g of e.guardrails) lines.push(`guardrail ${g.id} (${g.state}): ${g.law}`);
  return lines.map(escapeLine);
}

/**
 * @param {Guardrail} g
 * @returns {{ check: string | null, planned: boolean }}
 */
function checkOf(g) {
  const check = /** @type {Record<string, unknown> | undefined} */ (g.check);
  if (g.kind === 'engine') {
    const engine = typeof check?.engine === 'string' ? check.engine : null;
    let planned = false;
    try {
      planned = runs(g) && checkNameOf(g) !== null;
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
    }
    return { check: engine === null ? null : `engine ${engine}`, planned };
  }
  if (g.kind === 'builtin') {
    if (g.id === UNPLANNED_BUILTIN) return { check: 'judge (not run by check)', planned: false };
    const name = Object.hasOwn(BUILTIN_CHECKS, g.id) ? BUILTIN_CHECKS[g.id] : null;
    return { check: name === null ? null : `built-in ${name}`, planned: name !== null && runs(g) };
  }
  const runner = typeof check?.external === 'string' ? check.external : null;
  const command = typeof check?.command === 'string' ? `: ${check.command}` : '';
  return { check: runner === null ? null : `external ${runner}${command}`, planned: false };
}

/**
 * The state, law, proof and instead of one guardrail. It reads no file.
 * @param {Model} model
 * @param {string} id
 * @returns {{ explanation: GuardrailExplanation, lines: string[] }}
 */
export function explainGuardrail(model, id) {
  const g = model.guardrails.find((x) => x.id === id);
  if (!g) throw new ToolError('S2-USAGE', `the model has no guardrail ${JSON.stringify(id)}`, 'name the id of a guardrail in .square2/guardrails.json or .square2/guardrails.generated.json');
  const { check, planned } = checkOf(g);
  /** @type {GuardrailExplanation} */
  const e = { id: g.id, kind: g.kind, state: g.state, law: g.law, proof: g.proof ?? null, instead: g.instead ?? null, check, planned };
  const proof = e.proof === null
    ? 'proof none'
    : e.proof.kind === 'decision' ? `proof decision ${e.proof.anchor}` : `proof failure ${e.proof.commit} (replay ${e.proof.replay})`;
  const lines = [
    `guardrail ${g.id} (${g.kind}, ${g.state})`,
    `law ${g.law}`,
    proof,
    `instead ${e.instead ?? 'none'}`,
    `check ${check ?? 'none'}`,
    ...(g.scope ? [`scope ${g.scope.join(', ')}`] : []),
    ...(g.exclude ? [`exclude ${g.exclude.join(', ')}`] : []),
    `runs in check: ${planned ? 'yes' : 'no'}`,
  ];
  return { explanation: e, lines: lines.map(escapeLine) };
}
