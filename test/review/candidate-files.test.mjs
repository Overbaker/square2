import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { MAX_NAME_BYTES, candidatesFrom, parseCandidateAnswer } from '../../src/cli/review-cmd.mjs';
import { MAX_CANDIDATE_BYTES, MAX_FIXTURES_BYTES, MAX_FIXTURE_BYTES } from '../../src/learn/replay.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { findingKey } from '../../src/review/validate.mjs';
import { candidateRecord, g } from '../support/review-c-repo.mjs';
import { writeRunArtifacts } from '../support/review-artifacts.mjs';
import { FakeGitHub } from '../support/review-github.mjs';
import { REVIEW_TODAY, cleanup, reviewCli, reviewRepo, shown, tempDir } from '../support/review-repo.mjs';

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

test('parseCandidateAnswer refuses fixture trees that cannot be written and candidates over the limits of the replay', () => {
  assert.ok(parseCandidateAnswer(answer()), 'the plain candidate is accepted');
  const refused = {
    'a path equal to another': answer({ bad: [...BAD, { path: 'src/a.ts', content: 'y\n' }] }),
    'a path that is a directory of another': answer({ bad: [{ path: 'src/a', content: 'x\n' }, { path: 'src/a/b.ts', content: 'HACK\n' }] }),
    'the directory first': answer({ good: [{ path: 'src/a/b.ts', content: 'x\n' }, { path: 'src/a', content: 'x\n' }] }),
    'a part longer than 255 bytes': answer({ bad: [{ path: `src/${'n'.repeat(MAX_NAME_BYTES + 1)}.ts`, content: 'HACK\n' }] }),
    'a part longer than 255 bytes by its multi-byte characters': answer({ good: [{ path: `src/${'é'.repeat(128)}`, content: 'x\n' }] }),
    'an empty good tree': answer({ good: [] }),
    'an empty bad tree': answer({ bad: [] }),
    'a record over the limit': answer({ guardrail: candidateRecord('S2-HACK-X', BORN, { note: 'n'.repeat(MAX_CANDIDATE_BYTES) }) }),
    'a fixture over the limit': answer({ bad: [{ path: 'src/a.ts', content: 'H'.repeat(MAX_FIXTURE_BYTES + 1) }] }),
    'the fixtures together over the limit': answer({ bad: Array.from({ length: Math.ceil(MAX_FIXTURES_BYTES / MAX_FIXTURE_BYTES) + 1 }, (_, i) => ({ path: `src/f${i}.ts`, content: 'H'.repeat(MAX_FIXTURE_BYTES) })) }),
  };
  for (const [why, text] of Object.entries(refused)) assert.equal(parseCandidateAnswer(text), null, why);
  assert.ok(parseCandidateAnswer(answer({ bad: [{ path: `src/${'n'.repeat(MAX_NAME_BYTES)}`, content: 'HACK\n' }] })), 'a part of exactly 255 bytes is accepted');
  assert.ok(parseCandidateAnswer(answer({ bad: [{ path: 'src/a', content: 'x\n' }, { path: 'src/ab.ts', content: 'HACK\n' }] })), 'a common prefix that is no directory is accepted');
});

/**
 * A repository with a commit that brings the marker HACK, and its model.
 * @returns {Promise<{ dir: string, base: string, born: string, model: import('../../src/model/load.mjs').Model }>}
 */
async function defectRepo() {
  const repo = reviewRepo({ files: { 'src/a.ts': 'export const a = 1;\n' } });
  const base = repo.git(['rev-parse', 'HEAD']);
  writeFileSync(join(repo.root, 'src', 'a.ts'), 'export const a = 1; // HACK\n');
  g(repo.root, ['commit', '--quiet', '-am', 'defect']);
  const born = g(repo.root, ['rev-parse', 'HEAD']);
  const model = await loadModel(repo.root, { today: REVIEW_TODAY });
  assert.deepEqual(model.diagnostics, []);
  return { dir: repo.root, base, born, model };
}

/**
 * @param {string} born
 * @param {number[]} numbers
 */
function contextOf(born, numbers) {
  return { language: 'en', candidate_prompts: numbers.map((n) => ({ issue: { number: n, key: `k${n}`, born_from: born, title: 't', failure_case: 'f', path: 'src/a.ts', line: 1, enclosing_symbol: '<file>' }, file: `c${n}.md` })) };
}

/**
 * A stand-in of the replay of the learn layer: it fires on the commit, not on its parent.
 * @param {string[]} [replayed] the ids replayed
 */
function firing(replayed = []) {
  return async (/** @type {any} */ o) => {
    const record = JSON.parse(readFileSync(o.candidate, 'utf8'));
    replayed.push(record.id);
    return { guardrail: record.id, results: [{ report: { schema_version: 2, guardrail: record.id, commit: { sha: o.commit, fires: true }, parent: { sha: 'e'.repeat(40), fires: false } }, text: '', newly: true, findings: [] }] };
  };
}

test('a refused candidate counts neither for the duplicate rule nor for the replays: a valid one with the same pattern and scope after it is evaluated', async () => {
  const { dir, born, model } = await defectRepo();
  const record = (/** @type {string} */ id) => candidateRecord(id, born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } });
  const answers = [
    { issue: 1, answer: answer({ guardrail: record('S2-HACK-ONE'), good: [] }) },
    { issue: 2, answer: answer({ guardrail: record('S2-HACK-TWO'), bad: [{ path: 'src/a', content: 'x\n' }, { path: 'src/a/b.ts', content: 'HACK\n' }] }) },
    { issue: 3, answer: answer({ guardrail: record('S2-HACK-THREE'), bad: [{ path: 'src/a.ts', content: 'H'.repeat(MAX_FIXTURE_BYTES + 1) }] }) },
    { issue: 4, answer: answer({ guardrail: record('S2-HACK-FOUR') }) },
  ];
  /** @type {string[]} */
  const replayed = [];
  const res = await candidatesFrom({ context: contextOf(born, [1, 2, 3, 4]), analysis: /** @type {any} */ ({ candidates: answers }), root: dir, model, replay: /** @type {any} */ (firing(replayed)), today: REVIEW_TODAY });
  assert.deepEqual(replayed, ['S2-HACK-FOUR']);
  assert.deepEqual(res.posted.map((p) => p.rule_id), ['S2-HACK-FOUR']);
  assert.deepEqual(res.dropped, { 'invalid candidate': 3 });
});

/**
 * Run the work with TMPDIR set to a new directory of its own.
 * @template T
 * @param {(root: string) => Promise<T>} work
 * @returns {Promise<{ result: T, left: string[] }>} what the work returned and what is left in the directory
 */
async function inOwnTemp(work) {
  const root = mkdtempSync(join(tmpdir(), 'square2-own-temp-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try {
    const result = await work(root);
    return { result, left: readdirSync(root) };
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(root, { recursive: true, force: true });
  }
}

test('the temporary directory of a candidate is removed after a posted candidate, a dropped one and a replay that throws a tool error', async () => {
  const { dir, born, model } = await defectRepo();
  const run = (/** @type {any} */ replay) => candidatesFrom({ context: contextOf(born, [1]), analysis: /** @type {any} */ ({ candidates: [{ issue: 1, answer: answer({ guardrail: candidateRecord('S2-HACK-X', born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } }) }) }] }), root: dir, model, replay, today: REVIEW_TODAY });
  /** @type {string[]} */
  const seen = [];
  const watching = (/** @type {any} */ inner) => async (/** @type {any} */ o) => {
    seen.push(o.candidate);
    return inner(o);
  };
  const posted = await inOwnTemp(async (root) => {
    const res = await run(watching(firing()));
    assert.ok(seen.at(-1)?.startsWith(root), 'the candidate is written below the temporary root');
    return res;
  });
  assert.equal(posted.result.posted.length, 1);
  assert.deepEqual(posted.left, []);
  const silent = async (/** @type {any} */ o) => ({ guardrail: 'S2-HACK-X', results: [{ report: { schema_version: 2, guardrail: 'S2-HACK-X', commit: { sha: o.commit, fires: false }, parent: { sha: 'e'.repeat(40), fires: false } }, text: '', newly: false, findings: [] }] });
  const dropped = await inOwnTemp(() => run(watching(silent)));
  assert.equal(dropped.result.posted.length, 0);
  assert.deepEqual(dropped.left, []);
  const failing = async () => { throw new ToolError('S2-TOOL', 'the replay failed', 'run again'); };
  const thrown = await inOwnTemp(() => run(watching(failing)));
  assert.deepEqual(thrown.result.dropped, { 'replay failed': 1 });
  assert.deepEqual(thrown.left, []);
  assert.equal(seen.length, 3);
});

test('an error of the operating system while the files of a candidate are written drops it as invalid; review publish goes on and publishes its findings', async () => {
  const { dir, base, born } = await defectRepo();
  const deep = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, '0')}${'d.'.repeat((MAX_NAME_BYTES - 7) / 2)}`).join('/');
  const text = answer({ guardrail: candidateRecord('S2-HACK-DEEP', born, { check: { engine: 'pattern', options: { pattern: 'HACK' } } }), bad: [{ path: `src/${deep}.ts`, content: 'HACK\n' }] });
  assert.ok(parseCandidateAnswer(text), 'every part is short enough, so only the system refuses the path');
  const fake = new FakeGitHub({ repo: 'o/r' });
  fake.branches.main = born;
  const issue = fake.seed({ title: 'hack', body: '<!-- square2:finding:keyx -->\n', labels: ['square2', 'square2:review'], state: 'closed', state_reason: 'completed' });
  const art = writeRunArtifacts(tempDir('square2-cnd-os-'), { from_sha: base, to_sha: born, branch: 'main', context: { candidate_prompts: [{ issue: { number: issue.number, key: 'keyx', born_from: born, title: 'hack', failure_case: 'f', path: 'src/a.ts', line: 1, enclosing_symbol: '<file>' }, file: 'candidate.md' }] } });
  writeFileSync(join(art.analysis, 'candidates.json'), JSON.stringify([{ issue: issue.number, answer: text }]));
  const finding = { severity: 'Major', path: 'src/a.ts', line: 1, side: 'RIGHT', title: 'The marker stays in the code', body: 'b', failure_case: 'f', suggestion: 's', enclosing_symbol: '<file>', mechanizable: false, commit: born };
  const ok = { validate: async () => ({ ok: true, language: 'en', published: [{ ...finding, key: findingKey(finding) }], demoted: [], questions: [], suggestions: [] }) };
  const { result: r, left } = await inOwnTemp(() => reviewCli(['review', 'publish', '--root', dir, '--context', art.context, '--analysis', art.analysis], { cwd: dir, env: { GITHUB_TOKEN: 't' }, fake, review: ok }));
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stdout, /candidates dropped \(invalid candidate\): 1/);
  assert.match(r.stdout, /^created #\d+ Major /m);
  assert.ok(fake.issues.some((i) => i.title.includes('The marker stays in the code')), 'the finding is published');
  assert.deepEqual(left, [], 'the temporary directory of the candidate is gone');
  assert.doesNotMatch(r.stdout + r.stderr, /S2-TOOL|internal error/);
});
