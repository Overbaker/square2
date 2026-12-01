import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { fixtureFiles } from '../../src/checks/engine-util.mjs';
import { check, mapRuffOutput, ruffCommand, selection, selectorCovers } from '../../src/checks/engines/ruff.mjs';
import { cleanupEngineTemps, engineContext, engineModel, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun, recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const RUFF = TOOLS && join(TOOLS, 'python', '.venv', 'bin', 'ruff');
const HAVE_RUFF = Boolean(RUFF) && existsSync(RUFF);

/** @param {string} id @param {Record<string, unknown>} [options] */
const py = (id, options = {}) => guardrail(id, 'ruff', options, { scope: ['python/**'] });

test('ruff: filters by selected codes and maps locations', () => {
  const g = { ...py('S2-PY-BANNED-IMPORT', { select: 'TID251' }), exclude: ['python/gen/**'] };
  const out = JSON.stringify([
    { code: 'TID251', filename: '/r/python/a.py', location: { row: 2, column: 1 }, message: '`requests` is banned' },
    { code: 'E501', filename: '/r/python/a.py', location: { row: 3, column: 1 }, message: 'too long' },
    { code: 'TID251', filename: '/r/python/gen/b.py', location: { row: 1, column: 1 }, message: '`requests` is banned' },
  ]);
  assert.deepEqual(mapRuffOutput('/r', out, g, []), [{ guardrail: 'S2-PY-BANNED-IMPORT', path: 'python/a.py', line: 2, subject: 'TID251 `requests` is banned', message: 'TID251 `requests` is banned' }]);
  assert.throws(() => mapRuffOutput('/r', 'x', g, []), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
  assert.throws(() => mapRuffOutput('/r', '{}', g, []), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
});

test('ruff: selectors match exact code families; ALL covers everything', () => {
  assert.equal(selectorCovers('B', 'B006'), true);
  assert.equal(selectorCovers('B', 'BLE001'), false);
  assert.equal(selectorCovers('E5', 'E501'), true);
  assert.equal(selectorCovers('E5', 'E711'), false);
  assert.equal(selectorCovers('TID251', 'TID251'), true);
  assert.equal(selectorCovers('TID', 'TID251'), true);
  assert.equal(selectorCovers('ALL', 'PLR0913'), true);
  assert.deepEqual(selection(py('S2-PY-X', { select: 'TID251, E5', ignore: ['E501'] })), { select: ['E5', 'TID251'], ignore: ['E501'], args: [] });
});

test('ruff: a relative command path resolves against the repository root; the working directory is the repository root', async () => {
  const dir = writeTree(engineTemp(), { 'python/a.py': 'import requests\n', 'python/b.py': 'x = 1\n' });
  assert.deepEqual(ruffCommand({ model: engineModel(dir, { engines: { ruff: { command: ['python/.venv/bin/ruff'] } } }) }), [join(dir, 'python', '.venv', 'bin', 'ruff')]);
  assert.deepEqual(ruffCommand({ model: engineModel(dir, { engines: { ruff: { command: ['uv', 'run', '--project', 'python', 'ruff'] } } }) }), ['uv', 'run', '--project', 'python', 'ruff']);
  assert.deepEqual(ruffCommand({ model: engineModel(dir) }), ['ruff']);
  const rec = recordingRun((argv, opts) => fakeRun(['ruff', ...argv.slice(1)], opts));
  const res = await check.check(engineContext({ root: dir, guardrails: [py('S2-PY-BANNED-IMPORT', { select: 'TID251' })], policy: { engines: { ruff: { command: ['python/.venv/bin/ruff'] } } }, run: rec.run }));
  assert.deepEqual(res.findings, [{ guardrail: 'S2-PY-BANNED-IMPORT', path: 'python/a.py', line: 1, subject: 'TID251 `requests` is banned: use the shared client', message: 'TID251 `requests` is banned: use the shared client' }]);
  const checks = rec.calls.filter((c) => c.argv.includes('check'));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].argv[0], join(dir, 'python', '.venv', 'bin', 'ruff'));
  assert.equal(checks[0].opts.cwd, dir);
  assert.deepEqual(checks[0].argv.slice(checks[0].argv.indexOf('--') + 1), [join(dir, 'python', 'a.py'), join(dir, 'python', 'b.py')]);
});

test('ruff: only identical effective selections share a start of the tool', async () => {
  const repo = engineTemp();
  const ids = ['S2-PY-DEFAULT', 'S2-PY-TID-A', 'S2-PY-TID-B', 'S2-PY-ALL', 'S2-PY-TID-IGN'];
  const options = [{}, { select: 'TID251' }, { select: ['TID251'] }, { select: 'ALL' }, { select: 'TID251', ignore: 'E501' }];
  const targets = ids.map((id, i) => {
    const root = writeTree(engineTemp(), { 'python/a.py': 'import requests\n' });
    return { root, guardrails: [py(id, options[i])], files: () => fixtureFiles(root) };
  });
  const rec = recordingRun();
  const results = await check.checkMany?.(engineContext({ root: repo, mode: 'fixture', guardrails: [], run: rec.run }), targets);
  assert.deepEqual(results?.map((r) => r.findings.map((f) => f.guardrail)), ids.map((id) => [id]));
  const shapes = rec.calls.filter((c) => c.argv.includes('check')).map((c) => JSON.stringify([c.argv.includes('--select') ? c.argv[c.argv.indexOf('--select') + 1] : null, c.argv.includes('--ignore') ? c.argv[c.argv.indexOf('--ignore') + 1] : null])).sort();
  assert.deepEqual(shapes, ['["ALL",null]', '["TID251","E501"]', '["TID251",null]', '[null,null]'].sort(), 'TID-A and TID-B share one start; the others each get their own');
});

test('ruff: a command that cannot start is S2-ENGINE-MISSING naming policy.json', async () => {
  const dir = writeTree(engineTemp(), { 'python/a.py': 'x = 1\n' });
  await assert.rejects(
    check.check(engineContext({ root: dir, guardrails: [py('S2-PY-X')], policy: { engines: { ruff: { command: ['square2-no-such-ruff'] } } }, run })),
    (e) => e instanceof ToolError && /^\[S2-ENGINE-MISSING\] cannot run square2-no-such-ruff — Instead: install ruff on PATH or set policy\.engines\.ruff\.command in \.square2\/policy\.json/.test(e.line),
  );
});

test('ruff real tool: banned import with an inline configuration', { skip: !HAVE_RUFF && 'set SQUARE2_TOOLS_REPO to a repository with python/.venv/bin/ruff' }, async () => {
  const dir = writeTree(engineTemp(), { 'python/a.py': 'import requests\n' });
  const g = py('S2-PY-BANNED-IMPORT', { select: 'TID251', args: ['--config', "lint.flake8-tidy-imports.banned-api.requests.msg = 'use the client'"] });
  const res = await check.check(engineContext({ root: dir, guardrails: [g], policy: { engines: { ruff: { command: [RUFF] } } }, run }));
  assert.deepEqual(res.findings.map((f) => [f.path, f.line, f.subject]), [['python/a.py', 1, 'TID251 `requests` is banned: use the client']]);
});
