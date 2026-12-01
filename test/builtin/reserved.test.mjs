import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check as reserved } from '../../src/checks/builtin/reserved.mjs';
import { runs } from '../../src/model/guardrails.mjs';
import { LAYOUT } from '../support/model-fixture.mjs';
import { assertShape, cleanup, contextFor, evidenceRepo, lines, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-RESERVED';

/**
 * A repository with the reserved entry `editions`: strict, append_only, a unique numeric prefix
 * (capture group 2 of the prefix pattern), and two exclusions; the base commit holds
 * book-998.txt and book-999.txt.
 * @param {(m: any) => void} [edit]
 */
function editions(edit) {
  const repo = evidenceRepo((m) => {
    m.architecture.reserved = [{
      id: 'edition',
      dir: 'editions',
      pattern: '^([a-z]+)-([0-9]{3,4})[.]txt$',
      prefix_pattern: '^([a-z]+)-([0-9]{3,4})[.]',
      unique_prefix: 2,
      strict: true,
      append_only: true,
      exclude: ['README', 'intro-001.txt'],
      feeds: 'the edition loader',
      why: 'editions are installed in order',
      decided_by: LAYOUT,
    }];
    Object.assign(m.files, {
      'editions/README': 'notes\n',
      'editions/intro-001.txt': 'other consumer\n',
      'editions/book-998.txt': 'installed before\n',
      'editions/book-999.txt': 'installed\n',
    });
    if (edit) edit(m);
  });
  return { repo, base: repo.git(['rev-parse', 'HEAD']) };
}

/**
 * @param {{ root: string }} repo
 * @param {string | null} base
 */
async function run(repo, base) {
  const ctx = await contextFor(repo, [ID], { base });
  const res = await withoutWrites(repo.root, () => reserved.check(ctx));
  assertShape(res.findings, ID);
  assert.deepEqual(res.unknown, []);
  return res.findings;
}

test('prefix uniqueness includes matching exclusions, and strict names identify the stray file', async () => {
  const { repo, base } = editions();
  repo.put('editions/copy-001.txt', 'copy\n');
  writeFileSync(join(repo.root, 'editions/mistyped_name.txt'), '');
  const result = lines(await run(repo, base)).join('\n');
  assert.match(result, /copy-001\.txt.*shares prefix 1 with editions\/intro-001\.txt|intro-001\.txt.*shares prefix 1 with editions\/copy-001\.txt/);
  assert.match(result, /mistyped_name\.txt reserved\/edition: filename does not match the reserved pattern/);
  assert.doesNotMatch(result, /README/);
});

test('a malformed file name shares its declared prefix with a valid file', async () => {
  const { repo, base } = editions();
  repo.put('editions/book-1000.txt', 'new\n');
  repo.put('editions/book-1000.bad.txt', 'collision\n');
  const result = lines(await run(repo, base)).join('\n');
  assert.match(result, /book-1000\.txt reserved\/edition: shares prefix 1000 with editions\/book-1000\.bad\.txt/);
  assert.match(result, /book-1000\.bad\.txt reserved\/edition: filename does not match/);
});

test('raw CRLF bytes change an installed file even when git normalizes them to LF', async () => {
  const { repo, base } = editions();
  const path = 'editions/book-999.txt';
  repo.git(['config', 'core.autocrlf', 'input']);
  writeFileSync(join(repo.root, path), 'installed\r\n');
  assert.equal(repo.git(['-c', 'core.autocrlf=input', 'diff', 'HEAD', '--', path]), '');
  assert.deepEqual(await run(repo, base), [{
    guardrail: ID,
    path,
    subject: 'reserved edition: book-999.txt was changed or removed',
    message: 'reserved/edition: file present at the base was changed or removed',
    instead: 'restore the base file and append a new file',
  }]);
});

for (const action of ['edit', 'delete', 'rename']) {
  test(`a base commit names an installed file after a committed ${action}`, async () => {
    const { repo, base } = editions();
    const path = join(repo.root, 'editions/book-999.txt');
    if (action === 'edit') writeFileSync(path, 'revised\n');
    if (action === 'delete') rmSync(path);
    if (action === 'rename') renameSync(path, join(repo.root, 'editions/book-1000.txt'));
    repo.git(['add', '-A']);
    repo.commit(action);
    assert.match(lines(await run(repo, base)).join('\n'), /book-999\.txt reserved\/edition: file present at the base was changed or removed/);
  });
}

test('a new four-digit file alone passes', async () => {
  const { repo, base } = editions();
  repo.put('editions/book-1000.txt', 'new\n');
  assert.deepEqual(await run(repo, base), []);
  repo.commit('new edition');
  assert.deepEqual(await run(repo, base), []);
});

test('scenario: Late low number', async () => {
  const { repo, base } = editions();
  repo.put('editions/book-1000.txt', 'new\n');
  const tip = repo.commit('new edition');
  writeFileSync(join(repo.root, 'editions/book-997.txt'), 'gap\n');
  assert.deepEqual(await run(repo, base), [{
    guardrail: ID,
    path: 'editions/book-997.txt',
    subject: 'reserved edition: book-997.txt has a prefix that does not exceed the base',
    message: 'reserved/edition: new prefix 997 must exceed base prefix 999 in editions/book-999.txt',
    instead: 'append a file with a higher numeric prefix',
  }]);
  const later = await run(repo, tip);
  assert.deepEqual(lines(later), ['[ARCH-RESERVED] editions/book-997.txt reserved/edition: new prefix 997 must exceed base prefix 1000 in editions/book-1000.txt']);
  assert.equal(later[0]?.subject, 'reserved edition: book-997.txt has a prefix that does not exceed the base', 'the subject does not depend on the base');
});

test('scenario: Shallow history', async () => {
  const { repo } = editions();
  const ctx = await contextFor(repo, [ID], { base: null });
  const err = await toolErrorOf(() => reserved.check(ctx));
  assert.equal(err.code, 'S2-HISTORY');
  assert.match(err.message, /reserved entry edition is append_only/);
  assert.equal(err.instead, 'fetch the base commit or name one');
});

test('unique text captures and strict naming can each be enabled without a base', async () => {
  const entry = { id: 'style', dir: 'styles', pattern: '^([a-z]+)-[0-9][.]css$', exclude: [], feeds: 'the theme loader', why: 'one file per theme', decided_by: LAYOUT };
  /** @param {Record<string, unknown>} rule */
  const repoWith = (rule) => evidenceRepo((m) => {
    m.architecture.reserved = [rule];
    Object.assign(m.files, { 'styles/green-1.css': '', 'styles/green-2.css': '', 'styles/notes.txt': '' });
  });
  const duplicate = lines(await run(repoWith({ ...entry, unique_prefix: 1 }), null));
  assert.deepEqual(duplicate, ['[ARCH-RESERVED] styles/green-2.css reserved/style: shares prefix green with styles/green-1.css']);
  const stray = lines(await run(repoWith({ ...entry, strict: true }), null));
  assert.deepEqual(stray, ['[ARCH-RESERVED] styles/notes.txt reserved/style: filename does not match the reserved pattern or an exclusion']);
});

test('the check runs only when its record is in observe or enforce', async () => {
  for (const state of ['observe', 'enforce', 'demoted', 'proposed', 'retired']) {
    const { repo, base } = editions((m) => {
      m.guardrails = m.guardrails.map((/** @type {any} */ g) => (g.id === ID ? { ...g, state } : g));
    });
    writeFileSync(join(repo.root, 'editions/book-997.txt'), 'gap\n');
    const ctx = await contextFor(repo, [ID], { base });
    const given = { ...ctx, guardrails: ctx.model.guardrails.filter((g) => g.id === ID && runs(g)) };
    const res = await reserved.check(given);
    const expected = state === 'observe' || state === 'enforce' ? 1 : 0;
    assert.equal(res.findings.length, expected, state);
    if (expected === 0) assert.deepEqual(await reserved.check({ ...given, base: null }), { findings: [], version: 'builtin', unknown: [] }, `${state}: no base is needed`);
  }
});

test('the check returns no finding for an id it was not given', async () => {
  const { repo } = editions();
  writeFileSync(join(repo.root, 'editions/book-997.txt'), 'gap\n');
  const ctx = await contextFor(repo, ['ARCH-SYNC', 'ARCH-LEDGER'], { base: null });
  assert.deepEqual(await reserved.check(ctx), { findings: [], version: 'builtin', unknown: [] });
});

test('a base commit that cannot be read is [S2-HISTORY]', async () => {
  const { repo } = editions();
  const ctx = await contextFor(repo, [ID], { base: 'f'.repeat(40) });
  assert.equal((await toolErrorOf(() => reserved.check(ctx))).code, 'S2-HISTORY');
});
