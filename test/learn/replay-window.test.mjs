import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { MAX_SINCE_COMMITS, ReplayError, replay } from '../../src/learn/replay.mjs';
import { createRepo } from '../support/model-fixture.mjs';
import { ENGINE_ID, cleanup, commitAt, emptyCommits, headDay } from '../support/learn-fixture.mjs';

after(cleanup);

test('a window of exactly 500 first-parent commits is accepted', async () => {
  const repo = createRepo();
  repo.put('.square2/architecture.json', '{ not json');
  repo.commit('break the model');
  emptyCommits(repo.root, MAX_SINCE_COMMITS - 3);
  repo.remove('.square2/architecture.json');
  repo.commit('repair the model');
  assert.equal(Number(repo.git(['rev-list', '--count', '--first-parent', 'HEAD'])), MAX_SINCE_COMMITS);
  let err;
  try {
    await replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: headDay(repo.root) });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ReplayError, String(err));
  assert.equal(err.code, 'S2-MODEL', 'the window was accepted and the second commit was judged');
  assert.ok(err instanceof ToolError);
});

test('the window starts at midnight UTC of today minus the days and ends with today', async () => {
  const repo = createRepo(undefined, { commit: false });
  commitAt(repo.root, '2026-06-13T23:59:58Z', 'model');
  repo.put('docs/a.md', 'a\n');
  const before = commitAt(repo.root, '2026-06-13T23:59:59Z', 'one second before the window');
  repo.put('docs/b.md', 'b\n');
  const inside = commitAt(repo.root, '2026-06-14T00:00:01Z', 'one second into the window');
  repo.put('docs/c.md', 'c\n');
  const last = commitAt(repo.root, '2026-06-15T23:59:59Z', 'the last second of today');
  repo.put('docs/d.md', 'd\n');
  commitAt(repo.root, '2026-06-16T00:00:01Z', 'tomorrow');
  const { results } = await replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: '2026-06-15' });
  assert.deepEqual(results.map((r) => r.report.commit.sha), [inside, last]);
  assert.equal(results[0]?.report.parent.sha, before);
  const wider = await replay({ root: repo.root, guardrail: ENGINE_ID, since: 2, today: '2026-06-15' });
  assert.equal(wider.results.length, 4);
});
