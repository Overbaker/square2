import assert from 'node:assert/strict';
import { statusSnapshot } from '../../src/base/git.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { archRepo, builtin, checkContext } from './repo-fixture.mjs';

export { cleanup } from './repo-fixture.mjs';

/** The built-in ids of the checks reserved, sync and ledger. */
export const EVIDENCE_IDS = Object.freeze(['ARCH-LEDGER', 'ARCH-RESERVED', 'ARCH-SYNC']);

/**
 * A repository of repo-fixture with the built-in records of reserved, sync and ledger added in
 * enforce. `edit` changes the model and the files before anything is written.
 * @param {(m: import('./model-fixture.mjs').ModelSpec & { architecture: Record<string, any> }) => void} [edit]
 * @returns {ReturnType<typeof archRepo>}
 */
export function evidenceRepo(edit) {
  return archRepo((m) => {
    m.guardrails.push(...EVIDENCE_IDS.map(builtin));
    if (edit) edit(m);
  });
}

/**
 * A check context for the given ids, with `base` as the resolved base commit.
 * @param {{ root: string }} repo
 * @param {readonly string[]} ids
 * @param {{ base?: string | null, model?: (m: import('../../src/model/load.mjs').Model) => import('../../src/model/load.mjs').Model }} [opts]
 */
export async function contextFor(repo, ids, opts = {}) {
  const ctx = await checkContext(repo, { ids, ...(opts.model ? { model: opts.model } : {}) });
  return { ...ctx, base: opts.base ?? null };
}

/**
 * Run `work` and assert that the tracked and unignored state of the tree is the same after it.
 * @template T
 * @param {string} root
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export async function withoutWrites(root, work) {
  const before = await statusSnapshot(root);
  try {
    return await work();
  } finally {
    assert.deepEqual(await statusSnapshot(root), before, 'the check wrote into the tree');
  }
}

/**
 * Await `work` and return the ToolError it throws; fail when it throws anything else or nothing.
 * @param {() => Promise<unknown>} work
 * @returns {Promise<ToolError>}
 */
export async function toolErrorOf(work) {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err instanceof Error ? err.stack : String(err)}`);
    return err;
  }
  assert.fail('expected a ToolError, but nothing was thrown');
}

/**
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 * @returns {string[]} `[ID] path[:line] message`, sorted
 */
export function lines(findings) {
  return findings.map((f) => `[${f.guardrail}] ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`).sort();
}

/**
 * The common contract of a built-in check: no finding for another id, a path without `:line`,
 * a subject without a digit run that could be a count or a commit.
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 * @param {string} id
 */
export function assertShape(findings, id) {
  for (const f of findings) {
    assert.equal(f.guardrail, id);
    assert.doesNotMatch(f.path, /:\d+$/, 'the line is a field, not part of the path');
    assert.equal(typeof f.subject, 'string');
    assert.ok(f.subject.length > 0);
    assert.doesNotMatch(f.subject, /\b[0-9a-f]{7,64}\b/, 'no commit id in a subject');
  }
}
