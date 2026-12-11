import { ToolError } from '../base/diagnostics.mjs';
import { BUILTIN_IDS } from '../model/guardrails.mjs';
import { check as generated } from './builtin/generated.mjs';
import { check as ledger } from './builtin/ledger.mjs';
import { check as registries } from './builtin/registries.mjs';
import { check as reserved } from './builtin/reserved.mjs';
import { check as sync } from './builtin/sync.mjs';
import { check as units } from './builtin/units.mjs';
import { check as command } from './engines/command.mjs';
import { check as depcruise } from './engines/depcruise.mjs';
import { check as eslint } from './engines/eslint.mjs';
import { check as oxlint } from './engines/oxlint.mjs';
import { check as pattern } from './engines/pattern.mjs';
import { check as ruff } from './engines/ruff.mjs';
import { check as suppressions } from './engines/suppressions.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../model/load.mjs').Model} Model */
/** @typedef {import('../base/process.mjs').Run} Run */

/**
 * What a check returns.
 * @typedef {object} RawFinding
 * @property {string} guardrail
 * @property {string} path repository-relative, POSIX; '.' for the repository
 * @property {string} subject stable text: no count, no list; the fingerprint input
 * @property {number} [line]
 * @property {string} [message]
 * @property {string} [instead]
 */

/**
 * @typedef {object} CheckContext
 * @property {string} root the tree to check: work tree, replay worktree or fixture directory
 * @property {'tree'|'fixture'} mode
 * @property {Model} model
 * @property {Guardrail[]} guardrails the guardrails of this check, observe and enforce only
 * @property {() => Promise<string[]>} files tracked and untracked-unignored paths, sorted
 * @property {string|null} base the resolved base commit, for the reserved-file check
 * @property {Run} run allow-listed environment, shell false
 * @property {(line: string) => void} notice
 * @property {(name: string, pkg: string) => string[]} [resolveBin] for tests; without it an engine finds a Node tool below model.root
 * @property {import('./builtin/registries.mjs').Prepared} [prepared] set by check: the prepare commands of the registries, which ran before the self-test and RUN; the check of the registries then starts none
 */

/** @typedef {{ findings: RawFinding[], version: string, unknown: string[] }} CheckResult */
/** @typedef {{ root: string, guardrails: Guardrail[], files: () => Promise<string[]> }} CheckTarget */

/**
 * @typedef {object} Check
 * @property {string} name an engine name or a built-in name; key of CHECKS
 * @property {boolean} fixtures true: the self-test runs it on .square2/fixtures/<id>/{bad,good}
 * @property {(ctx: CheckContext) => Promise<CheckResult>} check
 * @property {(ctx: CheckContext, targets: CheckTarget[]) => Promise<CheckResult[]>} [checkMany]
 *   one start of the tool for several trees; results in the order of the targets
 */

/** @type {Readonly<Record<string, Check>>} */
export const ENGINE_CHECKS = Object.freeze({ command, depcruise, eslint, oxlint, pattern, ruff, suppressions });

/** @type {Readonly<Record<string, Check>>} */
export const CHECKS = Object.freeze({ ...ENGINE_CHECKS, generated, ledger, registries, reserved, sync, units });

/**
 * The check of each built-in id that `check` runs.
 * @type {Readonly<Record<string, string>>}
 */
export const BUILTIN_CHECKS = Object.freeze({
  'ARCH-EXPORTS': 'units',
  'ARCH-GENERATED': 'generated',
  'ARCH-LEDGER': 'ledger',
  'ARCH-REGISTRY': 'registries',
  'ARCH-RESERVED': 'reserved',
  'ARCH-SYNC': 'sync',
  'ARCH-TSCONFIG': 'units',
  'ARCH-UNIT': 'units',
});

for (const c of Object.values(CHECKS)) Object.freeze(c);

/** The built-in id that `check` never plans: the judge runs it. */
export const UNPLANNED_BUILTIN = 'ARCH-POLICY';

/**
 * The name of the check that runs a guardrail: its engine for kind engine, the built-in check for
 * kind builtin. Null means the guardrail is never planned: kind external, ARCH-POLICY, and an id
 * that is none of the built-in ids of the tool (the model refuses such a record). An engine that
 * the map does not hold and a built-in id of the tool without a check are `S2-MODEL`.
 * @param {Pick<Guardrail, 'id' | 'kind' | 'check'>} guardrail
 * @param {Readonly<Record<string, string>>} [checks] the check of each built-in id
 * @returns {string | null}
 */
export function checkNameOf(guardrail, checks = BUILTIN_CHECKS) {
  if (guardrail.kind === 'external') return null;
  if (guardrail.kind === 'engine') {
    const engine = /** @type {{ engine?: unknown } | undefined} */ (guardrail.check)?.engine;
    if (typeof engine === 'string' && Object.hasOwn(ENGINE_CHECKS, engine)) return engine;
    throw new ToolError('S2-MODEL', `guardrail ${guardrail.id} names ${typeof engine === 'string' ? `the engine ${JSON.stringify(engine)}, which is no engine` : 'no engine'}`, `set check.engine of guardrail ${guardrail.id} to one of ${Object.keys(ENGINE_CHECKS).join(', ')}`);
  }
  if (guardrail.kind === 'builtin') {
    if (guardrail.id === UNPLANNED_BUILTIN || !BUILTIN_IDS.includes(guardrail.id)) return null;
    if (Object.hasOwn(checks, guardrail.id)) return /** @type {string} */ (checks[guardrail.id]);
    throw new ToolError('S2-MODEL', `guardrail ${guardrail.id} is of kind builtin, but no built-in check runs ${guardrail.id}`, `use one of the built-in ids ${Object.keys(checks).join(', ')}, or change the kind of guardrail ${guardrail.id}`);
  }
  throw new ToolError('S2-MODEL', `guardrail ${guardrail.id} has the unknown kind ${JSON.stringify(guardrail.kind)}`, `set the kind of guardrail ${guardrail.id} to engine, builtin or external`);
}
