import { CLASSES, catcherLayers, validateLedger } from '../checks/builtin/ledger.mjs';

/** @typedef {import('../checks/builtin/ledger.mjs').DefectClass} DefectClass */
/** @typedef {import('../checks/builtin/ledger.mjs').Defect} Defect */
/** @typedef {import('../checks/index.mjs').RawFinding} RawFinding */

/**
 * @typedef {object} RecallRow
 * @property {DefectClass} layer
 * @property {number} caught the defects of the class that a guardrail of the layer, or the bare
 * layer, caught with valid evidence
 * @property {number} total the defects of the class: the denominator of this row only
 * @property {number[]} ids the ids of the caught defects, ascending
 */

/**
 * @typedef {object} Recall
 * @property {boolean} valid whether the ledger and its evidence have no finding
 * @property {RawFinding[]} findings
 * @property {RecallRow[]} rows one for each layer, in the order gate, tests, review, human
 */

/**
 * Recall for each class over its own denominator, from the valid lines of a ledger. A catch counts
 * when its catcher stands for the layer of the class and the pair `<defect id>:<catcher>` is not
 * unproven.
 * @param {ReadonlyArray<Pick<Defect, 'id' | 'class' | 'caught_by'>>} defects
 * @param {ReadonlyMap<string, string>} layerOf
 * @param {ReadonlySet<string>} unproven
 * @returns {RecallRow[]}
 */
export function recallRows(defects, layerOf, unproven) {
  return CLASSES.map((layer) => {
    const own = defects.filter((d) => d.class === layer);
    const caught = own.filter((d) => d.caught_by.some((c) => layerOf.get(c) === layer && !unproven.has(`${d.id}:${c}`)));
    return { layer, caught: caught.length, total: own.length, ids: caught.map((d) => d.id).sort((a, b) => a - b) };
  });
}

/**
 * Recall for each of the layers gate, tests, review and human: of the defects of that class, how
 * many a guardrail of that layer (or the bare layer) caught with valid evidence, and which. A catch
 * of a gate guardrail counts only when one of its tracked replay reports shows it firing on the
 * introducing commit and not on its first parent.
 * @param {string} root
 * @param {import('../model/load.mjs').Model} model
 * @param {(line: string) => void} notice gets the lines that a failed git command printed
 * @returns {Promise<Recall>}
 */
export async function recall(root, model, notice) {
  const ledger = await validateLedger(root, model, notice);
  const rows = recallRows(ledger.defects, catcherLayers(model.guardrails), ledger.unproven);
  return { valid: ledger.findings.length === 0, findings: ledger.findings, rows };
}

/**
 * The lines of `ledger --print-recall`: one row for each layer, `<layer>: <n> of <m>` and the ids
 * of the caught defects; `ledger: not valid` and no counts when the ledger is not valid.
 * @param {Recall} result
 * @returns {string[]}
 */
export function recallLines(result) {
  if (!result.valid) return ['ledger: not valid'];
  return result.rows.map((r) => `${r.layer}: ${r.caught} of ${r.total}${r.ids.length > 0 ? ` (${r.ids.map((id) => `#${id}`).join(', ')})` : ''}`);
}
