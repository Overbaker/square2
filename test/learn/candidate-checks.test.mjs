import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { evaluateCandidate, validateCandidate } from '../../src/learn/candidate.mjs';
import { MAX_CANDIDATE_BYTES, ReplayError, readCandidateFile, replay } from '../../src/learn/replay.mjs';
import { tempDir } from '../support/model-fixture.mjs';
import { CANDIDATE_ID, ENGINE_ID, TODAY, candidateFiles, candidateRecord, cleanup, historyRepo } from '../support/learn-fixture.mjs';

after(cleanup);

/**
 * @param {() => Promise<unknown>} work
 * @returns {Promise<ToolError>}
 */
async function toolError(work) {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${err instanceof Error ? err.stack : String(err)}`);
    return err;
  }
  assert.fail('expected a ToolError');
}

/** @param {string} commit */
const failure = (commit) => ({ kind: 'failure', commit, replay: `.square2/replay/${CANDIDATE_ID}.json` });

test('scenario: Candidate in observe, without a proof: the state is looked at first', async () => {
  const res = validateCandidate(candidateRecord({ state: 'observe', proof: null }));
  assert.equal(res.ok, false);
  if (!res.ok) assert.deepEqual(res.problems, ['a candidate must be in state "proposed", not "observe"']);
  const { repo } = historyRepo();
  const files = candidateFiles(candidateRecord({ state: 'observe', proof: null }));
  const out = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, today: TODAY });
  assert.equal(out.post, false);
  assert.match(out.lines[0] ?? '', /must be in state "proposed"/);
});

test('a text with U+0000 is a problem of the candidate', () => {
  const res = validateCandidate(candidateRecord({ note: 'a\u0000b' }));
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.problems.some((p) => p.includes('U+0000')), res.problems.join(' | '));
});

test('an id the model already has, and a failure proof of another commit, are refused', () => {
  const ids = validateCandidate(candidateRecord(), { existingIds: [CANDIDATE_ID] });
  assert.equal(ids.ok, false);
  if (!ids.ok) assert.match(ids.problems.join(' | '), /already has a guardrail S2-NO-EVAL/);
  const c = 'c'.repeat(40);
  assert.equal(validateCandidate(candidateRecord({ proof: failure(c) }), { commit: c.slice(0, 12) }).ok, true);
  assert.equal(validateCandidate(candidateRecord({ proof: failure(c) }), { commit: 'd'.repeat(40) }).ok, false);
  assert.equal(validateCandidate(candidateRecord(), { commit: c }).ok, false, 'a candidate of a commit needs a failure proof');
});

test('a candidate file above 262,144 bytes, or a link, is [S2-USAGE]', async () => {
  const { repo, c1 } = historyRepo();
  const big = candidateFiles({ ...candidateRecord(), note: 'x'.repeat(MAX_CANDIDATE_BYTES) });
  assert.equal((await toolError(async () => readCandidateFile(big.file))).code, 'S2-USAGE');
  assert.equal((await toolError(() => replay({ root: repo.root, candidate: big.file, fixtures: big.fixtures, commit: c1, today: TODAY }))).code, 'S2-USAGE');
  const out = await evaluateCandidate({ root: repo.root, candidate: big.file, fixtures: big.fixtures, today: TODAY });
  assert.deepEqual([out.post, out.reason], [false, 'invalid candidate']);
  assert.match(out.lines[0] ?? '', /\[S2-USAGE\] the candidate file holds \d+ bytes/);
  const files = candidateFiles(candidateRecord());
  const link = join(files.dir, 'link.json');
  symlinkSync(files.file, link);
  const err = await toolError(() => replay({ root: repo.root, candidate: link, fixtures: files.fixtures, commit: c1, today: TODAY }));
  assert.equal(err.code, 'S2-USAGE');
  assert.match(err.message, /no regular file/);
});

test('fixtures are required for a candidate: [S2-USAGE] for replay and for evaluateCandidate', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const err = await toolError(() => replay({ root: repo.root, candidate: files.file, commit: c1, today: TODAY }));
  assert.equal(err.code, 'S2-USAGE');
  assert.ok(err instanceof ReplayError);
  assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, today: TODAY }))).code, 'S2-USAGE');
});

test('fixtures: a bad tree with a file, no link, no path that leaves, no secret', async () => {
  const { repo, c1 } = historyRepo();
  const record = candidateRecord({ proof: failure(c1) });
  /** @type {Array<[ReturnType<typeof candidateFiles>, RegExp]>} */
  const cases = [];
  cases.push([candidateFiles(record, { bad: {} }), /bad holds no regular file/]);
  const linked = candidateFiles(record);
  symlinkSync(join(linked.dir, 'guardrail.json'), join(linked.fixtures, 'bad', 'src', 'link.ts'));
  cases.push([linked, /bad\/src\/link\.ts is a link/]);
  const outside = candidateFiles(record);
  const elsewhere = tempDir('square2-elsewhere-');
  writeFileSync(join(elsewhere, 'a.ts'), "export const a = eval('1');\n");
  symlinkSync(elsewhere, join(outside.fixtures, 'bad', 'up'));
  cases.push([outside, /bad\/up is a link/]);
  const sideLink = candidateFiles(record, { good: {} });
  symlinkSync(elsewhere, join(sideLink.fixtures, 'good'));
  cases.push([sideLink, /the fixtures\/good is a link/]);
  cases.push([candidateFiles(record, { bad: { 'src/a.ts': `export const t = 'ghp_${'a'.repeat(36)}'; eval('1');\n` } }), /looks like it holds a secret/]);
  cases.push([candidateFiles(record, { bad: { [`src/ghp_${'b'.repeat(36)}.ts`]: "eval('1');\n" } }), /looks like it holds a secret/]);
  for (const [files, message] of cases) {
    const err = await toolError(() => replay({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY }));
    assert.equal(err.code, 'S2-USAGE', String(message));
    assert.match(err.message, message);
    const out = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, today: TODAY });
    assert.deepEqual([out.post, out.reason], [false, 'invalid candidate'], String(message));
    assert.ok(out.lines.some((l) => message.test(l)), out.lines.join(' | '));
  }
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('evaluateCandidate refuses an id that the model already has', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ id: ENGINE_ID, proof: failure(c1) }));
  const out = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, today: TODAY });
  assert.deepEqual([out.post, out.reason], [false, 'invalid candidate']);
  assert.match(out.lines.join(' | '), /already has a guardrail S2-NO-VENDOR/);
  const other = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, today: TODAY, existingIds: [] });
  assert.equal(other.reason, 'invalid candidate', 'the ids of the model count also with an empty existingIds');
  const given = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const named = await evaluateCandidate({ root: repo.root, candidate: given.file, fixtures: given.fixtures, today: TODAY, existingIds: [CANDIDATE_ID] });
  assert.equal(named.reason, 'invalid candidate');
});

test('evaluateCandidate: the commit of the review must be the commit of the proof', async () => {
  const { repo, c1, c2 } = historyRepo();
  const files = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const wrong = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c2, today: TODAY });
  assert.deepEqual([wrong.post, wrong.reason], [false, 'invalid candidate']);
  const right = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: c1, today: TODAY });
  assert.equal(right.post, true, right.lines.join('\n'));
});

test('evaluateCandidate resolves each commit first and compares full ids; empty and outside the history are refused', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const byName = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commits: ['HEAD~1'], today: TODAY });
  assert.equal(byName.post, true, byName.lines.join('\n'));
  assert.equal(byName.replays[0]?.commit, c1);
  assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commits: [''], today: TODAY }))).code, 'S2-USAGE');
  repo.git(['checkout', '-q', '-b', 'loose']);
  repo.put('docs/loose.md', 'loose\n');
  const loose = repo.commit('not in main');
  repo.git(['checkout', '-q', 'main']);
  for (const commit of [loose, 'f'.repeat(40)]) {
    assert.equal((await toolError(() => evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commits: [commit], today: TODAY }))).code, 'S2-HISTORY', commit);
  }
});

test('replay and evaluateCandidate give resolveBin to the pipeline', async () => {
  const { repo, c1 } = historyRepo();
  const files = candidateFiles(candidateRecord({ proof: failure(c1) }));
  const resolveBin = () => ['never-used'];
  /** @type {unknown[]} */
  const seen = [];
  /** @type {typeof replay} */
  const fake = async (options) => {
    seen.push(options.resolveBin);
    return replay(options);
  };
  const out = await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, today: TODAY, resolveBin, replay: fake });
  assert.equal(out.post, true, out.lines.join('\n'));
  assert.deepEqual(seen, [resolveBin]);
  const lint = candidateFiles(candidateRecord({ check: { engine: 'eslint', options: { rule: 'no-eval' } } }));
  repo.put('eslint.config.mjs', 'export default [];\n');
  repo.commit('lint config');
  repo.put('docs/more.md', 'more\n');
  repo.commit('more');
  /** @type {string[][]} */
  const started = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv) => {
    started.push(argv);
    return { code: 0, signal: null, stdout: '[]', stderr: '' };
  };
  await replay({ root: repo.root, candidate: lint.file, fixtures: lint.fixtures, commit: 'HEAD', today: TODAY, run, resolveBin: () => ['fake-eslint-bin'] }).catch((err) => {
    if (!(err instanceof ToolError)) throw err;
  });
  assert.ok(started.some((argv) => argv.includes('fake-eslint-bin')), JSON.stringify(started));
});
