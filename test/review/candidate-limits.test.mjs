import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_CANDIDATE_FILES, MAX_NAME_BYTES, candidatesFrom, parseCandidateAnswer } from '../../src/cli/review-cmd.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { MAX_BODY, renderCandidateComment, renderCandidateNote } from '../../src/review/render.mjs';
import { MAX_ANALYSIS_FILE_BYTES, RunError, readAnalysis } from '../../src/review/run.mjs';
import { candidateRecord, g } from '../support/review-c-repo.mjs';
import { writeRunArtifacts } from '../support/review-artifacts.mjs';
import { REVIEW_TODAY, cleanup, reviewRepo, tempDir } from '../support/review-repo.mjs';

after(cleanup);

const BORN = 'c'.repeat(40);
const GOOD = [{ path: 'src/a.ts', content: 'export {};\n' }];
const BAD = [{ path: 'src/a.ts', content: '// HACK\n' }];

/**
 * @param {{ bad?: Array<{ path: string, content: string }>, good?: Array<{ path: string, content: string }>, guardrail?: Record<string, any> }} [o]
 * @returns {string}
 */
function answer(o = {}) {
  return JSON.stringify({ guardrail: o.guardrail ?? candidateRecord('S2-HACK-X', BORN, { check: { engine: 'pattern', options: { pattern: 'HACK' } } }), fixtures: { bad: o.bad ?? BAD, good: o.good ?? GOOD }, rationale: 'r' });
}

/** @param {number} n @param {string} [prefix] */
const many = (n, prefix = 'src/f') => Array.from({ length: n }, (_, i) => ({ path: `${prefix}${i}.ts`, content: '' }));

test('at most 64 fixture files in both trees together; 40000 are refused at once', () => {
  assert.equal(MAX_CANDIDATE_FILES, 64);
  assert.ok(parseCandidateAnswer(answer({ bad: many(32), good: many(32) })), '64 files are accepted');
  assert.equal(parseCandidateAnswer(answer({ bad: many(33), good: many(32) })), null, '65 files are refused');
  const t0 = Date.now();
  assert.equal(parseCandidateAnswer(answer({ bad: many(40000) })), null);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test('fixture paths are compared without case and in the composed form', () => {
  assert.equal(parseCandidateAnswer(answer({ bad: [{ path: 'src/A.ts', content: 'HACK\n' }, { path: 'src/a.ts', content: 'HACK\n' }] })), null, 'one file on a file system without case');
  assert.equal(parseCandidateAnswer(answer({ good: [{ path: 'src/Lib', content: 'x\n' }, { path: 'src/lib/b.ts', content: 'x\n' }] })), null, 'a file that is a directory of another without case');
  assert.equal(parseCandidateAnswer(answer({ bad: [{ path: 'src/é.ts', content: 'HACK\n' }, { path: 'src/é.ts', content: 'HACK\n' }] })), null, 'composed and decomposed are one name');
  assert.equal(parseCandidateAnswer(answer({ bad: [{ path: 'src/É.ts', content: 'HACK\n' }, { path: 'src/é.ts', content: 'HACK\n' }] })), null, 'and without case');
});

test('a path with a part .git in any case is refused', () => {
  for (const path of ['.git/config', 'src/.git/hooks/pre-commit', 'src/.GIT/x', '.Git']) assert.equal(parseCandidateAnswer(answer({ bad: [{ path, content: 'HACK\n' }] })), null, path);
  assert.ok(parseCandidateAnswer(answer({ bad: [{ path: 'src/.gitignore', content: 'HACK\n' }] })), '.gitignore is a plain name');
});

test('a path with DEL, a C1 control, a line or paragraph separator, a zero-width or a direction character is refused', () => {
  for (const ch of ['\u007f', '\u0085', '\u009b', '\u2028', '\u2029', '\u200b', '\u200d', '\u202e', '\u2066', '\ufeff']) {
    assert.equal(parseCandidateAnswer(answer({ bad: [{ path: `src/a${ch}b.ts`, content: 'HACK\n' }] })), null, `U+${ch.codePointAt(0)?.toString(16).padStart(4, '0')}`);
  }
});

test('readAnalysis refuses a file of the analysis directory over the limit with the error of a file that is no JSON', () => {
  const art = writeRunArtifacts(tempDir('square2-ana-limit-'), { from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40) });
  writeFileSync(join(art.analysis, 'candidates.json'), `[${' '.repeat(MAX_ANALYSIS_FILE_BYTES)}]`);
  assert.throws(() => readAnalysis(art.analysis), (e) => e instanceof RunError && e.message === 'analysis candidates.json is not JSON');
  writeFileSync(join(art.analysis, 'candidates.json'), '[]');
  writeFileSync(join(art.analysis, 'result.json'), ' '.repeat(MAX_ANALYSIS_FILE_BYTES + 1));
  assert.throws(() => readAnalysis(art.analysis), (e) => e instanceof RunError && e.message === 'analysis result.json is not JSON');
});

/**
 * A repository with a commit that brings the marker HACK, and its model.
 */
async function defectRepo() {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  writeFileSync(join(repo.root, 'src', 'a.ts'), 'export const a = 1; // HACK\n');
  g(repo.root, ['commit', '--quiet', '-am', 'defect']);
  const born = g(repo.root, ['rev-parse', 'HEAD']);
  const model = await loadModel(repo.root, { today: REVIEW_TODAY });
  assert.deepEqual(model.diagnostics, []);
  return { dir: repo.root, born, model };
}

/** @param {string[]} replayed */
function firing(replayed) {
  return async (/** @type {any} */ o) => {
    const record = JSON.parse(readFileSync(o.candidate, 'utf8'));
    replayed.push(record.id);
    return { guardrail: record.id, results: [{ report: { schema_version: 2, guardrail: record.id, commit: { sha: o.commit, fires: true }, parent: { sha: 'e'.repeat(40), fires: false } }, text: '', newly: true, findings: [] }] };
  };
}

/**
 * @param {string} born
 * @param {number[]} numbers
 */
function contextOf(born, numbers) {
  return { language: 'en', candidate_prompts: numbers.map((n) => ({ issue: { number: n, key: `k${n}`, born_from: born, title: 't', failure_case: 'f', path: 'src/a.ts', line: 1, enclosing_symbol: '<file>' }, file: `c${n}.md` })) };
}

test('a candidate whose files cannot be written takes neither the key of its pattern and scope nor a replay', async () => {
  const { dir, born, model } = await defectRepo();
  const record = (/** @type {string} */ id) => candidateRecord(id, born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } });
  const deep = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, '0')}${'d.'.repeat((MAX_NAME_BYTES - 7) / 2)}`).join('/');
  const unwritable = answer({ guardrail: record('S2-HACK-DEEP'), bad: [{ path: `src/${deep}.ts`, content: 'HACK\n' }] });
  assert.ok(parseCandidateAnswer(unwritable));
  /** @type {string[]} */
  const replayed = [];
  const answers = [1, 2, 3].map((n) => ({ issue: n, answer: unwritable.replace('S2-HACK-DEEP', `S2-HACK-DEEP${n}`) }));
  answers.push({ issue: 4, answer: answer({ guardrail: record('S2-HACK-OK') }) });
  const res = await candidatesFrom({ context: contextOf(born, [1, 2, 3, 4]), analysis: /** @type {any} */ ({ candidates: answers }), root: dir, model, replay: /** @type {any} */ (firing(replayed)), today: REVIEW_TODAY });
  assert.deepEqual(replayed, ['S2-HACK-OK']);
  assert.deepEqual(res.posted.map((p) => p.rule_id), ['S2-HACK-OK']);
  assert.deepEqual(res.dropped, { 'invalid candidate': 3 });
});

test('a valid candidate whose comment would be longer than the limit of a published body is dropped as invalid before its replay', async () => {
  const { dir, born, model } = await defectRepo();
  const record = candidateRecord('S2-HACK-BIG', born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } });
  const big = answer({ guardrail: record, bad: [{ path: 'src/a.ts', content: `// HACK\n${'x'.repeat(MAX_BODY)}\n` }] });
  assert.ok(parseCandidateAnswer(big), 'within the limits of the replay');
  /** @type {string[]} */
  const replayed = [];
  const res = await candidatesFrom({ context: contextOf(born, [1]), analysis: /** @type {any} */ ({ candidates: [{ issue: 1, answer: big }] }), root: dir, model, replay: /** @type {any} */ (firing(replayed)), today: REVIEW_TODAY });
  assert.deepEqual(replayed, [], 'the size is known before the replay');
  assert.deepEqual(res.posted, []);
  assert.deepEqual(res.dropped, { 'invalid candidate': 1 });
  const small = await candidatesFrom({ context: contextOf(born, [1]), analysis: /** @type {any} */ ({ candidates: [{ issue: 1, answer: answer({ guardrail: record, bad: [{ path: 'src/a.ts', content: `// HACK\n${'x'.repeat(MAX_BODY - 5000)}\n` }] }) }] }), root: dir, model, replay: /** @type {any} */ (firing([])), today: REVIEW_TODAY });
  assert.equal(small.posted.length, 1, 'a comment within the limit is posted');
});

test('candidates whose comments would be too long take neither the key of their pattern and scope nor a replay: a valid fourth one is posted', async () => {
  const { dir, born, model } = await defectRepo();
  const record = (/** @type {string} */ id) => candidateRecord(id, born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } });
  const long = (/** @type {string} */ id) => answer({ guardrail: record(id), bad: [{ path: 'src/a.ts', content: `// HACK\n${'x'.repeat(MAX_BODY)}\n` }] });
  /** @type {string[]} */
  const replayed = [];
  const answers = [{ issue: 1, answer: long('S2-HACK-L1') }, { issue: 2, answer: long('S2-HACK-L2') }, { issue: 3, answer: long('S2-HACK-L3') }, { issue: 4, answer: answer({ guardrail: record('S2-HACK-FOURTH') }) }];
  const res = await candidatesFrom({ context: contextOf(born, [1, 2, 3, 4]), analysis: /** @type {any} */ ({ candidates: answers }), root: dir, model, replay: /** @type {any} */ (firing(replayed)), today: REVIEW_TODAY });
  assert.deepEqual(replayed, ['S2-HACK-FOURTH']);
  assert.deepEqual(res.posted.map((p) => p.rule_id), ['S2-HACK-FOURTH']);
  assert.deepEqual(res.dropped, { 'invalid candidate': 3 });
});

test('the length of a candidate comment is measured with the longer of both languages, not only the language of the context', async () => {
  const { dir, born, model } = await defectRepo();
  const record = candidateRecord('S2-HACK-LANG', born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } });
  /** @param {number} n @param {'en' | 'zh'} language */
  const length = (n, language) => {
    const fixtures = { bad: [{ path: 'src/a.ts', content: `// HACK\n${'x'.repeat(n)}\n` }], good: GOOD };
    const body = renderCandidateComment({ candidate: { guardrail: record, fixtures }, report: { commit: { sha: born } }, issue: 1, language });
    return `<!-- square2:candidate:${record.id} -->\n<!-- square2:candidate-run:${'0'.repeat(64)} -->\n${renderCandidateNote(record.id, body, language)}`.length;
  };
  let n = MAX_BODY - 2000;
  while (length(n, 'zh') <= MAX_BODY) n++;
  n--;
  assert.ok(length(n, 'zh') <= MAX_BODY && length(n, 'en') > MAX_BODY, 'fits in Chinese, not in English');
  const text = answer({ guardrail: record, bad: [{ path: 'src/a.ts', content: `// HACK\n${'x'.repeat(n)}\n` }] });
  /** @type {string[]} */
  const replayed = [];
  const res = await candidatesFrom({ context: { ...contextOf(born, [1]), language: 'zh' }, analysis: /** @type {any} */ ({ candidates: [{ issue: 1, answer: text }] }), root: dir, model, replay: /** @type {any} */ (firing(replayed)), today: REVIEW_TODAY });
  assert.deepEqual(replayed, []);
  assert.deepEqual(res.dropped, { 'invalid candidate': 1 });
});
