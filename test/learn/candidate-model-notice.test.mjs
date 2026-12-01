import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateCandidate } from '../../src/learn/candidate.mjs';
import { TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';
import { candidateFiles, candidateRecord } from '../support/learn-fixture.mjs';

after(cleanup);

test('a candidate in a repository with a broken index: what git printed is a notice of the loader', async () => {
  const repo = createRepo();
  writeFileSync(join(repo.root, '.git/index'), 'garbage');
  const files = candidateFiles(candidateRecord());
  /** @type {string[]} */
  const notices = [];
  await evaluateCandidate({ root: repo.root, candidate: files.file, fixtures: files.fixtures, commit: 'HEAD', today: TODAY, notice: (l) => { notices.push(l); }, replay: async () => ({ guardrail: 'x', results: [] }) });
  assert.ok(notices.some((l) => l.startsWith('git (reading the model): ') && l.includes('index')), notices.join('\n'));
});
