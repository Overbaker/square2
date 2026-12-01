import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check as reserved } from '../../src/checks/builtin/reserved.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { LAYOUT } from '../support/model-fixture.mjs';
import { assertShape, cleanup, contextFor, evidenceRepo, lines, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-RESERVED';

/**
 * The reserved entry `editions` of reserved.test.mjs: strict, append_only, a unique numeric
 * prefix, two exclusions; the base holds book-998.txt and book-999.txt.
 * @param {Record<string, unknown>} [rule]
 * @param {Record<string, string>} [files] the files of the directory instead of the four of the base
 */
function editions(rule = {}, files) {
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
      ...rule,
    }];
    Object.assign(m.files, files ?? {
      'editions/README': 'notes\n',
      'editions/intro-001.txt': 'other consumer\n',
      'editions/book-998.txt': 'installed before\n',
      'editions/book-999.txt': 'installed\n',
    });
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
  return { findings: res.findings, ctx };
}

test('a base file with an invalid prefix is reported once', async () => {
  const { repo, base } = editions({ pattern: '^([a-z]+)-([a-z]+)[.]txt$', prefix_pattern: undefined, exclude: ['README'] }, {
    'editions/README': 'notes\n',
    'editions/book-abc.txt': 'installed\n',
  });
  const { findings } = await run(repo, base);
  assert.deepEqual(lines(findings), ['[ARCH-RESERVED] editions/book-abc.txt reserved/edition: invalid prefix from capture group 2']);
});

test('a new file with another name whose prefix equals the highest prefix of the base must exceed it', async () => {
  const { repo, base } = editions();
  repo.put('editions/page-999.txt', 'same number\n');
  const text = lines((await run(repo, base)).findings);
  assert.ok(text.includes('[ARCH-RESERVED] editions/page-999.txt reserved/edition: new prefix 999 must exceed base prefix 999 in editions/book-999.txt'), text.join('\n'));
});

test('a base file removed from the index that stays on disk was changed or removed', async () => {
  const { repo, base } = editions();
  repo.git(['rm', '-q', '--cached', '--', 'editions/book-998.txt']);
  assert.deepEqual(lines((await run(repo, base)).findings), ['[ARCH-RESERVED] editions/book-998.txt reserved/edition: file present at the base was changed or removed']);
});

test('a changed excluded file that matches the pattern was changed or removed', async () => {
  const { repo, base } = editions();
  writeFileSync(join(repo.root, 'editions/intro-001.txt'), 'changed exclusion\n');
  assert.deepEqual(lines((await run(repo, base)).findings), ['[ARCH-RESERVED] editions/intro-001.txt reserved/edition: file present at the base was changed or removed']);
});

test('a reserved directory replaced by a link cannot be read', async () => {
  /**
   * @param {{ root: string }} repo
   * @param {string | null} base
   */
  const linked = async (repo, base) => {
    const ctx = await contextFor(repo, [ID], { base });
    renameSync(join(repo.root, 'editions'), join(repo.root, 'editions-real'));
    symlinkSync('editions-real', join(repo.root, 'editions'));
    const res = await withoutWrites(repo.root, () => reserved.check(ctx));
    assertShape(res.findings, ID);
    return res.findings;
  };
  const { repo, base } = editions();
  const findings = await linked(repo, base);
  assert.ok(findings.some((f) => f.path === 'editions' && f.subject === 'reserved edition: directory cannot be read'), lines(findings).join('\n'));
  const noBase = editions({ append_only: false });
  assert.deepEqual((await linked(noBase.repo, null)).map((f) => [f.path, f.subject]), [['editions', 'reserved edition: directory cannot be read']]);
});

test('the fingerprints of different faults differ', async () => {
  const { repo, base } = editions();
  writeFileSync(join(repo.root, 'editions/book-999.txt'), 'revised\n');
  repo.put('editions/copy-998.txt', 'copy\n');
  writeFileSync(join(repo.root, 'editions/stray name.txt'), '');
  writeFileSync(join(repo.root, 'editions/book-997.txt'), 'gap\n');
  const { findings, ctx } = await run(repo, base);
  const final = finalizeFindings(findings, ctx.guardrails);
  const kinds = new Set(final.map((f) => `${f.path}\0${f.subject}`));
  assert.ok(kinds.size >= 5, [...kinds].join('\n'));
  assert.equal(new Set(final.map((f) => f.fingerprint)).size, kinds.size);
});
