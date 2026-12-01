import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { gateItems } from '../../src/issues/publish.mjs';
import { loadPolicy } from '../../src/review/prepare.mjs';
import { promptPrefix } from '../../src/review/prompt.mjs';
import { checkReport, cleanup, reportFinding, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const REPO = fileURLToPath(new URL('../..', import.meta.url));

test('the checks listed in the review prompt are the guardrails in enforce that name a fix', () => {
  const guardrails = [
    { id: 'S2-IN-OBSERVE', kind: 'engine', state: 'observe', instead: 'fix the observed thing' },
    { id: 'S2-NO-INSTEAD', kind: 'external', state: 'enforce' },
    { id: 'S2-ENFORCED', kind: 'engine', state: 'enforce', instead: 'use the port' },
  ];
  const policy = loadPolicy({ toolRoot: REPO, square2Dir: tempDir('square2-prompt-'), guardrails, triagePatterns: [] });
  assert.deepEqual(policy.enforcedRules, [{ id: 'S2-ENFORCED', instead: 'use the port' }]);
  const prefix = promptPrefix(policy);
  assert.ok(prefix.includes('- `S2-ENFORCED`: use the port'));
  assert.ok(!prefix.includes('S2-IN-OBSERVE') && !prefix.includes('S2-NO-INSTEAD'));
});

test('a gate item counts the findings of class new of its fingerprint: three without a line and one baselined give one issue with (+3 ', () => {
  const fingerprint = 'f'.repeat(64);
  const findings = [
    reportFinding({ fingerprint, line: null, occurrence: 0 }),
    reportFinding({ fingerprint, line: null, occurrence: 1 }),
    reportFinding({ fingerprint, line: null, occurrence: 2 }),
    reportFinding({ fingerprint, line: null, occurrence: 3, class: 'baselined' }),
  ];
  const items = gateItems(checkReport({ findings }));
  assert.equal(items.length, 1);
  assert.ok(items[0].body.includes('(+3 '), items[0].body);
});
