import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { selectJourneys } from '../../src/kernel/impact.mjs';
import { TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

test('impact against a base with a broken index: the model line, and what git printed as a notice', async () => {
  const repo = createRepo();
  writeFileSync(join(repo.root, '.git/index'), 'garbage');
  /** @type {string[]} */
  const notices = [];
  await assert.rejects(selectJourneys({ root: repo.root, base: 'HEAD', files: null, today: TODAY, notice: (l) => { notices.push(l); } }), (e) => e instanceof ToolError && e.message.includes('. cannot be read by git (git ls-files exited 128)'));
  assert.ok(notices.length > 0 && notices.every((l) => l.startsWith('git (reading the model): ')), notices.join('\n'));
  assert.ok(notices.some((l) => l.includes('index')) && !notices.some((l) => l.includes(repo.root)), notices.join('\n'));
});
