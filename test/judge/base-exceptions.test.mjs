import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from '../../src/base/clock.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { formatModelFile } from '../../src/model/load.mjs';
import { ENGINE_ID, TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';
import { judge, shown } from '../support/judge-fixture.mjs';

after(cleanup);

const FILE = '.square2/exceptions.json';
const EXCEPTION = { id: 'E-0001', guardrail: ENGINE_ID, scope: 'src/legacy/**', reason: 'legacy code', owner: 'team-core', adr: 'ADR-1', created_at: addDays(TODAY, -10), expires_at: addDays(TODAY, 30) };
const { id: _id, ...WITHOUT_ID } = EXCEPTION;

/** @type {Array<[string, unknown, string]>} */
const CASES = [
  ['an extra top-level key', { schema_version: 2, exceptions: [EXCEPTION], other: 1 }, '/other is not an allowed property'],
  ['no schema_version', { exceptions: [EXCEPTION] }, 'lacks required property "schema_version"'],
  ['an entry that is text', { schema_version: 2, exceptions: ['just-text'] }, '/exceptions/0 must be object'],
  ['an entry without an id', { schema_version: 2, exceptions: [WITHOUT_ID] }, '/exceptions/0 lacks required property "id"'],
  ['an expires_at that is no date', { schema_version: 2, exceptions: [{ ...EXCEPTION, expires_at: 'soon' }] }, '/exceptions/0/expires_at must match'],
  ['duplicate ids', { schema_version: 2, exceptions: [EXCEPTION, EXCEPTION] }, 'exception E-0001 duplicate id'],
];

test('an invalid exceptions file at the base is [S2-MODEL] naming the file, exit 2, not an empty file', async () => {
  const grown = { fingerprint: fingerprint(ENGINE_ID, 'src/app.ts', 'pg'), guardrail: ENGINE_ID, path: 'src/app.ts', subject: 'pg', count: 1 };
  for (const [name, doc, problem] of CASES) {
    const repo = createRepo();
    repo.put(FILE, formatModelFile(doc));
    const base = repo.commit('invalid exceptions');
    repo.write('exceptions', { schema_version: 2, exceptions: [] });
    repo.write('baseline', { schema_version: 2, entries: [grown] });
    repo.commit('repair and grow');
    const result = await judge(repo, base);
    assert.equal(result.exitCode, 2, `${name}: ${shown(result)}`);
    assert.ok(result.stderr.split('\n').some((l) => l.startsWith(`[S2-MODEL] ${FILE} `) && l.includes(problem)), `${name}: ${shown(result)}`);
  }
});
