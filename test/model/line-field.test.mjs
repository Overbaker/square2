import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../../src/base/schema.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { EXTERNAL_ID, TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

const SCHEMA = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
const LINE = { $ref: '#/$defs/line' };

/** @param {unknown} value */
const lineErrors = (value) => validate(value, LINE, SCHEMA);

test('a line is a text with a character that is no white space and without a line break', () => {
  for (const ok of ['npm test', 'a', ' x ', 'run a | b', 'x\ty']) assert.deepEqual(lineErrors(ok), [], JSON.stringify(ok));
  for (const bad of ['', ' ', '\t', 'run x\n<!-- square2:end enforcement -->', 'a\rb', 'a\u2028b', 'a\u2029b', 'x\n', '\ny', 42, null]) {
    assert.notDeepEqual(lineErrors(bad), [], JSON.stringify(bad));
  }
});

test('policy.commands.check, policy.commands.generate and check.command of kind external are lines; their marks stay', () => {
  const commands = SCHEMA.$defs.policy.properties.commands.properties;
  for (const key of ['check', 'generate']) {
    assert.deepEqual(commands[key], { $ref: '#/$defs/line', 'x-policy': 'description' });
  }
  assert.deepEqual(SCHEMA.$defs.external_check.properties.command, { $ref: '#/$defs/line', 'x-policy': 'description' });
  const line = SCHEMA.$defs.line;
  assert.equal(line.type, 'string');
  assert.equal(line.allOf.length, 2);
  for (const part of line.allOf) assert.equal(typeof part.pattern, 'string');
});

test('a text of 1 MB that ends with a line break is refused in less than a second', () => {
  const text = `${'a'.repeat(1024 * 1024 - 1)}\n`;
  const start = performance.now();
  const errors = lineErrors(text);
  const ms = performance.now() - start;
  assert.notDeepEqual(errors, []);
  assert.ok(ms < 1000, `took ${ms} ms`);
  const spaces = `${' '.repeat(1024 * 1024 - 1)}\n`;
  const start2 = performance.now();
  assert.notDeepEqual(lineErrors(spaces), []);
  assert.ok(performance.now() - start2 < 1000);
});

test('the model refuses a command with a line break in each of the three fields', async () => {
  /** @type {Array<(m: import('../support/model-fixture.mjs').ModelSpec) => void>} */
  const edits = [
    (m) => { m.policy.commands = { check: 'run x\n<!-- square2:end enforcement -->', generate: 'square2 generate' }; },
    (m) => { m.policy.commands = { check: 'square2 check', generate: 'gen\r\nmore' }; },
    (m) => { m.guardrails = m.guardrails.map((g) => (g.id === EXTERNAL_ID ? { ...g, check: { external: 'test', command: 'npm test\u2028x' } } : g)); },
  ];
  for (const edit of edits) {
    const repo = createRepo(edit);
    const { diagnostics } = await loadModel(repo.root, { today: TODAY });
    assert.ok(diagnostics.length > 0, 'the model is refused');
  }
  const fine = createRepo((m) => { m.policy.commands = { check: 'npm run gate', generate: 'npm run gen' }; });
  assert.deepEqual((await loadModel(fine.root, { today: TODAY })).diagnostics, []);
});
