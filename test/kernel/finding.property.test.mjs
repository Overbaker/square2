import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { guardrail } from '../support/kernel-fixture.mjs';

const RUNS = { numRuns: 250 };
const RULE = 'S2-TOY-USE';
const G = [guardrail(RULE)];

/**
 * @param {string} path
 * @param {string} text
 */
function extract(path, text) {
  return text.split('\n').flatMap((line, i) => {
    const m = /^\s*use\s+(.+?)\s*;\s*$/.exec(line);
    return m ? [{ guardrail: RULE, path, subject: m[1], line: i + 1 }] : [];
  });
}

/** @param {ReturnType<typeof finalizeFindings>} fs */
const keys = (fs) => fs.map((f) => `${f.fingerprint}#${f.occurrence}`).sort();

const word = fc.stringMatching(/^[a-z@/.-]{1,8}$/);
const subjectWords = fc.array(word, { minLength: 1, maxLength: 3 });
const ws = fc.stringMatching(/^[ \t]{1,4}$/);

test('fingerprints with their occurrences ignore line moves and white space, and change with the subject', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 12 }),
      fc.array(subjectWords, { minLength: 4, maxLength: 4 }),
      fc.array(fc.tuple(fc.nat(), fc.constantFrom('', '// note', 'const x = 1;', '  ')), { maxLength: 10 }),
      fc.array(ws, { minLength: 1, maxLength: 8 }),
      fc.nat(),
      (picks, pool, inserts, spaces, target) => {
        const path = 'src/a.ts';
        const original = picks.map((p) => `use ${pool[p].join(' ')};`);
        const before = keys(finalizeFindings(extract(path, original.join('\n')), G));

        let k = 0;
        const sp = () => spaces[k++ % spaces.length];
        const edited = picks.map((p) => `${sp()}use${sp()}${pool[p].join(sp())}${sp()};${sp()}`);
        for (const [pos, filler] of inserts) edited.splice(pos % (edited.length + 1), 0, filler);
        const after = keys(finalizeFindings(extract(path, edited.join('\n')), G));
        assert.deepEqual(after, before);

        const changed = original.slice();
        const idx = target % changed.length;
        changed[idx] = `use ${pool[picks[idx]].join(' ')}-changed;`;
        const mutated = keys(finalizeFindings(extract(path, changed.join('\n')), G));
        assert.notDeepEqual(mutated, before);
      },
    ),
    RUNS,
  );
});
