import { compareStrings } from '../base/canonical-json.mjs';
import { ToolError, valueText } from '../base/diagnostics.mjs';
import { globProblem, matchGlob } from '../base/glob.mjs';
import { runs } from '../model/guardrails.mjs';
import { checkNameOf } from '../checks/index.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../model/load.mjs').Model} Model */

/**
 * @typedef {object} Plan
 * @property {'all' | 'only'} mode
 * @property {string[]} only the id globs that narrowed the plan, sorted; empty in mode all
 * @property {Guardrail[]} guardrails the planned guardrails, sorted by id
 * @property {Map<string, Guardrail[]>} groups check name to its planned guardrails, sorted by name and id
 */

const USAGE = 'S2-USAGE';

/**
 * @param {readonly Guardrail[]} guardrails
 * @returns {Array<{ guardrail: Guardrail, name: string }>} every guardrail that check runs, with its check, sorted by id
 */
function runnable(guardrails) {
  /** @type {Array<{ guardrail: Guardrail, name: string }>} */
  const out = [];
  for (const g of guardrails) {
    if (!runs(g) || (g.kind !== 'engine' && g.kind !== 'builtin')) continue;
    const name = checkNameOf(g);
    if (name !== null) out.push({ guardrail: g, name });
  }
  return out.sort((a, b) => compareStrings(a.guardrail.id, b.guardrail.id));
}

/**
 * @param {unknown} only
 * @returns {string[]}
 */
function checkedGlobs(only) {
  if (!Array.isArray(only) || only.length === 0) throw new ToolError(USAGE, '--only needs at least one guardrail id glob', 'name the guardrails to run, for example --only \'S2-DEP-*\'');
  for (const glob of only) {
    if (typeof glob !== 'string') throw new ToolError(USAGE, `--only holds ${valueText(glob, { quote: false })}, which is no glob`, 'give --only guardrail id globs');
    const problem = globProblem(glob);
    if (problem !== null) throw new ToolError(USAGE, `--only ${JSON.stringify(glob)} ${problem}`, 'give --only a valid guardrail id glob');
  }
  return [...new Set(/** @type {string[]} */ (only))].sort(compareStrings);
}

/**
 * The guardrails that check runs: kind engine or builtin, in observe or enforce, with a check of the
 * tool (kind external and ARCH-POLICY never run). `only` narrows the plan to the ids that match one
 * of its globs; a glob that is no glob or that matches no guardrail of the full plan is S2-USAGE.
 * @param {Pick<Model, 'guardrails'>} model
 * @param {{ only?: readonly string[] | null }} [options]
 * @returns {Plan}
 */
export function plan(model, { only } = {}) {
  const all = runnable(model.guardrails);
  const narrowed = only !== undefined && only !== null;
  const globs = narrowed ? checkedGlobs(only) : [];
  for (const glob of globs) {
    if (!all.some((p) => matchGlob(p.guardrail.id, glob))) {
      throw new ToolError(USAGE, `--only ${JSON.stringify(glob)} matches no guardrail that check runs`, 'name a guardrail of kind engine or builtin in observe or enforce');
    }
  }
  const chosen = narrowed ? all.filter((p) => globs.some((glob) => matchGlob(p.guardrail.id, glob))) : all;
  /** @type {Map<string, Guardrail[]>} */
  const byName = new Map();
  for (const { guardrail, name } of chosen) {
    const list = byName.get(name);
    if (list) list.push(guardrail);
    else byName.set(name, [guardrail]);
  }
  const groups = new Map([...byName].sort((a, b) => compareStrings(a[0], b[0])));
  return { mode: narrowed ? 'only' : 'all', only: globs, guardrails: chosen.map((p) => p.guardrail), groups };
}
