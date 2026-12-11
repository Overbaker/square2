import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BUILTIN_IDS, ENGINES, STATE_RANK, STATES, duplicateIdProblems, guardrailProblems, patternOptionsProblem, runs,
} from '../../src/model/guardrails.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { ENGINE_ID, TODAY, baseModel, engineGuardrail, modelTexts } from '../support/model-fixture.mjs';
import { formatModelFile } from '../../src/model/load.mjs';
import { matchGlob } from '../../src/base/glob.mjs';

const LINE = /^\[S2-MODEL\] [^\n]+ — Instead: [^\n]+$/;

/**
 * @param {import('../support/model-fixture.mjs').ModelSpec} m
 * @returns {import('../../src/model/load.mjs').ModelTexts}
 */
function textsOf(m) {
  const t = modelTexts(m);
  return Object.fromEntries(Object.entries(MODEL_FILES).map(([k, path]) => [k, t[path] ?? null]));
}

/**
 * @param {(m: import('../support/model-fixture.mjs').ModelSpec) => void} [edit]
 */
function parse(edit) {
  const m = baseModel();
  if (edit) edit(m);
  return readModelTexts(textsOf(m), { today: TODAY });
}

/**
 * @param {(g: Record<string, any>) => void} edit
 */
function parseEngine(edit) {
  return parse((m) => edit(/** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID))));
}

/**
 * @param {{ diagnostics: string[] }} res
 * @param {string} expected
 */
function assertRejected(res, expected) {
  assert.ok(res.diagnostics.length > 0, `expected ${expected}`);
  for (const d of res.diagnostics) assert.match(d, LINE);
  assert.ok(res.diagnostics.some((d) => d.includes(expected)), `${expected} not in\n${res.diagnostics.join('\n')}`);
}

test('the constants', () => {
  assert.deepEqual(Object.entries(STATE_RANK).sort((a, b) => a[1] - b[1]).map(([s]) => s), ['retired', 'demoted', 'proposed', 'observe', 'enforce']);
  assert.deepEqual([...STATES], ['retired', 'demoted', 'proposed', 'observe', 'enforce']);
  assert.deepEqual([...ENGINES], ['command', 'depcruise', 'eslint', 'oxlint', 'pattern', 'ruff', 'suppressions']);
  assert.equal(BUILTIN_IDS.length, 9);
  assert.ok(BUILTIN_IDS.every((id) => id.startsWith('ARCH-')));
  for (const state of STATES) assert.equal(runs({ state }), state === 'observe' || state === 'enforce');
});

test('a valid model parses without diagnostics', () => {
  const res = parse();
  assert.deepEqual(res.diagnostics, []);
  assert.equal(res.guardrails.length, 3);
});

for (const field of ['id', 'kind', 'state', 'layer', 'class', 'level', 'owner', 'law', 'proof']) {
  test(`guardrail missing ${field}`, () => {
    assertRejected(parseEngine((g) => { delete g[field]; }), `lacks required property "${field}"`);
  });
}

for (const id of ['S2', 'S2-', '-S2-X', 'S2--X', 'S2_X-Y', 'S2-X Y']) {
  test(`invalid id ${JSON.stringify(id)}`, () => {
    assertRejected(parseEngine((g) => { g.id = id; }), '/id must match');
  });
}

test('an id with lower-case letters is valid', () => {
  assert.deepEqual(parse((m) => { /** @type {Record<string, any>} */ (m.guardrails[2]).id = 'adapter-composition-root'; }).diagnostics, []);
});

for (const level of [0, 5, 2.5, '2']) {
  test(`invalid level ${JSON.stringify(level)}`, () => {
    assertRejected(parseEngine((g) => { g.level = level; }), '/guardrails/1/level');
  });
}

for (const [field, value] of /** @type {Array<[string, unknown]>} */ ([['state', 'enabled'], ['kind', 'rule'], ['layer', 'gate-keeper'], ['class', 'temporary']])) {
  test(`invalid ${field} ${JSON.stringify(value)}`, () => {
    assertRejected(parseEngine((g) => { g[field] = value; }), `/guardrails/1/${field} must be one of`);
  });
}

test('unknown engine', () => {
  assertRejected(parseEngine((g) => { g.check = { engine: 'nope' }; }), `guardrail ${ENGINE_ID} names the unknown engine nope`);
});

test('an engine guardrail that runs needs check.engine, a scope and an instead', () => {
  assertRejected(parseEngine((g) => { delete g.check; }), `guardrail ${ENGINE_ID} is in enforce without check.engine`);
  assertRejected(parseEngine((g) => { delete g.scope; }), `guardrail ${ENGINE_ID} is in enforce without a scope`);
  assertRejected(parseEngine((g) => { delete g.instead; }), `guardrail ${ENGINE_ID} is in enforce without an instead`);
  assertRejected(parseEngine((g) => { g.scope = []; }), '/guardrails/1/scope must have at least 1 item');
  assertRejected(parseEngine((g) => { g.check = { external: 'test' }; }), 'its check names an external runner');
  assert.deepEqual(parseEngine((g) => { g.state = 'proposed'; delete g.check; delete g.scope; delete g.instead; }).diagnostics, []);
});

test('law and instead are one non-empty line', () => {
  assertRejected(parseEngine((g) => { g.law = ''; }), 'needs a law of one non-empty line');
  assertRejected(parseEngine((g) => { g.law = '   '; }), 'needs a law of one non-empty line');
  assertRejected(parseEngine((g) => { g.law = 'one\ntwo'; }), 'needs a law of one non-empty line');
  assertRejected(parseEngine((g) => { g.instead = ''; }), 'has an instead that is not one non-empty line');
  assertRejected(parseEngine((g) => { g.instead = 'a\r\nb'; }), 'has an instead that is not one non-empty line');
});

test('scope and exclude globs must compile', () => {
  assertRejected(parseEngine((g) => { g.scope = ['src/[z-a].ts']; }), 'scope glob "src/[z-a].ts"');
  assertRejected(parseEngine((g) => { g.exclude = ['../x/**']; }), '/guardrails/1/exclude/0 must match');
});

test('require_reason belongs to the suppressions engine', () => {
  assertRejected(parseEngine((g) => { g.require_reason = true; }), 'has require_reason, which only the engine suppressions knows');
  assert.deepEqual(parseEngine((g) => { g.check = { engine: 'suppressions' }; g.require_reason = true; }).diagnostics, []);
  assertRejected(parseEngine((g) => { g.check = { engine: 'suppressions' }; g.require_reason = 'yes'; }), '/guardrails/1/require_reason must be boolean');
});

test('pattern options are checked', () => {
  for (const [options, expected] of /** @type {Array<[Record<string, unknown>, string]>} */ ([
    [{ pattern: '(a+)+' }, 'pattern has a nested quantifier'],
    [{ pattern: '(?:x*)*' }, 'pattern has a nested quantifier'],
    [{ pattern: '(.)\\1' }, 'pattern uses a backreference'],
    [{ pattern: 'a', flags: 'gy' }, 'flags may only use i, m, s and u'],
    [{ pattern: 'a'.repeat(501) }, 'pattern is longer than 500 characters'],
    [{ pattern: 'a', exec: 'rm' }, 'unknown pattern option exec'],
    [{}, 'pattern must be a non-empty regex'],
    [{ pattern: '(' }, 'pattern is not a valid regex'],
  ])) {
    assert.ok(patternOptionsProblem(options)?.startsWith(expected), JSON.stringify(options));
    assertRejected(parseEngine((g) => { g.check = { engine: 'pattern', options }; }), `has invalid pattern options: ${expected}`);
  }
  assert.equal(patternOptionsProblem({ pattern: 'CREATE OR REPLACE FUNCTION', flags: 'i', require_absent: '^-- supersedes:' }), null);
});

test('kinds: builtin has no check and no scope; external needs check.external', () => {
  const builtin = (/** @type {(g: Record<string, any>) => void} */ edit) => parse((m) => edit(/** @type {Record<string, any>} */ (m.guardrails[0])));
  assertRejected(builtin((g) => { g.check = { engine: 'pattern', options: { pattern: 'x' } }; }), 'is of kind builtin and may not have a check');
  assertRejected(builtin((g) => { g.scope = ['src/**']; }), 'is of kind builtin and may not have a scope');
  const external = (/** @type {(g: Record<string, any>) => void} */ edit) => parse((m) => edit(/** @type {Record<string, any>} */ (m.guardrails[2])));
  assertRejected(external((g) => { delete g.check; }), 'is of kind external without check.external');
  assertRejected(external((g) => { g.check = { external: 'lint' }; }), '/guardrails/2/check must match any of 2 alternatives');
  assertRejected(external((g) => { g.scope = ['src/**']; }), 'is of kind external and may not have a scope');
});

test('the prefix ARCH- belongs to kind builtin; a built-in id comes from the fixed list', () => {
  assert.deepEqual(guardrailProblems(/** @type {any} */ ({ ...engineGuardrail(), id: 'ARCH-UNIT' })), ['guardrail ARCH-UNIT uses the prefix ARCH-, which belongs to kind builtin']);
  assert.ok(guardrailProblems(/** @type {any} */ ({ id: 'S2-BUILT-IN', kind: 'builtin', state: 'enforce', law: 'x.' }))[0]?.includes('no built-in id'));
});

test('unknown field', () => {
  assertRejected(parseEngine((g) => { g.colour = 'red'; }), '/guardrails/1/colour is not an allowed property');
});

test('duplicate ids within one file and over both files', () => {
  assertRejected(parse((m) => { m.guardrails.push(engineGuardrail()); }), `guardrail ${ENGINE_ID} is defined 2 times in .square2/guardrails.json`);
  assertRejected(parse((m) => { m.generated = [engineGuardrail()]; }), `guardrail ${ENGINE_ID} is defined in both .square2/guardrails.json and .square2/guardrails.generated.json`);
  assert.deepEqual(duplicateIdProblems([{ file: 'a', guardrails: [{ id: 'X-Y' }] }, { file: 'b', guardrails: [{ id: 'X-Z' }] }]), []);
});

test('a newline in an id is escaped in the diagnostic', () => {
  const res = parseEngine((g) => { g.id = 'bad\nid'; });
  assertRejected(res, '/id must match');
  assert.ok(res.diagnostics.every((d) => !d.includes('\n')));
});

test('a schema error in one record keeps the rules of the others', () => {
  const res = parse((m) => {
    /** @type {Record<string, any>} */ (m.guardrails[0]).level = 9;
    /** @type {Record<string, any>} */ (m.guardrails[2]).law = 'a\nb';
  });
  assert.equal(res.diagnostics.length, 2, res.diagnostics.join('\n'));
  assert.deepEqual(res.guardrails.map((g) => g.id).sort(), [ENGINE_ID, 'S2-TESTS-RUN']);
});

test('policy: approval_source is base or candidate, has no default and no mark; any other value is invalid', () => {
  assert.deepEqual(parse((m) => { m.policy.approval_source = 'base'; }).diagnostics, []);
  assert.equal(parse((m) => { m.policy.approval_source = 'candidate'; }).policy.approval_source, 'candidate');
  assert.equal(parse().policy.approval_source, undefined);
  for (const value of ['head', 'Candidate', '', null, true, ['candidate']]) {
    assertRejected(parse((m) => { m.policy.approval_source = value; }), '/approval_source must be one of "base", "candidate"');
  }
  const schema = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  const field = schema.$defs.policy.properties.approval_source;
  assert.deepEqual([field['x-policy'], field.default, schema.$defs.policy.required.includes('approval_source')], [undefined, undefined, false]);
});

test('policy: required keys, defaults, unknown keys and the schema marks', () => {
  for (const key of ['branch', 'approvers', 'protected', 'max_exception_ttl_days', 'vendored_path']) {
    assertRejected(parse((m) => { delete m.policy[key]; }), `.square2/policy.json / lacks required property "${key}"`);
  }
  assertRejected(parse((m) => { m.policy.max_exception_ttl_days = 0; }), '/max_exception_ttl_days must be >= 1');
  assertRejected(parse((m) => { m.policy.escapes = { enabled: true }; }), '/escapes is not an allowed property');
  assertRejected(parse((m) => { m.policy.engines = { nope: {} }; }), '/engines/nope');
  assertRejected(parse((m) => { m.policy.watched = ['package.json']; }), '/watched/0 must match');
  assertRejected(parse((m) => { m.policy.schema_version = 1; }), '/schema_version must be 2');
  const res = parse((m) => { m.policy.watched = ['package.json#/scripts/test']; m.policy.engines = { ruff: { command: ['uv', 'run', 'ruff'] }, eslint: { config: 'eslint.config.mjs' } }; });
  assert.deepEqual(res.diagnostics, []);
  const defaults = parse().policy;
  assert.deepEqual(defaults.commands, { check: 'square2 check', generate: 'square2 generate' });
  assert.deepEqual([defaults.watched, defaults.generated, defaults.anchors.length, defaults.engines, defaults.enforcement_file], [[], [], 1, {}, null]);
  const schema = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  assert.equal(schema.$id, 'urn:square2:schema:model:v2');
  const p = schema.$defs.policy.properties;
  assert.deepEqual([p.approvers['x-policy'], p.protected['x-policy'], p.watched['x-policy'], p.max_exception_ttl_days['x-policy'], p.generated['x-policy'], p.anchors['x-policy']], ['permissions', 'coverage', 'coverage', 'maximum', 'permissions', 'permissions']);
  const g = schema.$defs.guardrail.properties;
  assert.deepEqual([g.law['x-policy'], g.instead['x-policy'], g.owner['x-policy'], g.scope['x-policy'], g.exclude['x-policy'], g.state['x-policy']], ['description', 'description', 'description', 'coverage', 'permissions', undefined]);
  assert.equal(schema.$defs.review.properties.exclude['x-policy'], 'permissions');
  assert.equal(schema.$defs.review.properties.escapes, undefined);
  for (const key of ['integration_branch', 'commands', 'approvers', 'anchors', 'guardrails']) assert.equal(schema.$defs.architecture.properties[key], undefined, key);
  const marks = new Set();
  JSON.stringify(schema, (k, v) => { if (k === 'x-policy') marks.add(v); return v; });
  const allowed = ['description', 'coverage', 'permissions', 'minimum', 'maximum', 'ordered', 'fixed-records', 'fixed-map', 'by-kind', 'added-obligation', 'active', 'fresh-inputs'];
  for (const mark of marks) assert.ok(allowed.includes(mark), mark);
});

test('review and lock files are checked by the schema', () => {
  assert.deepEqual(parse((m) => { m.review = { schema_version: 2, language: 'zh', reviewers: [{ family: 'a', model: 'b' }], exclude: ['docs/**'], budget: false, trailers: { author: ['Co-Authored-By'] } }; }).diagnostics, []);
  assertRejected(parse((m) => { m.review = { schema_version: 2, review_exclude: [] }; }), '.square2/review.json /review_exclude is not an allowed property');
  assertRejected(parse((m) => { m.review = { schema_version: 2, escapes: { enabled: true } }; }), '/escapes is not an allowed property');
  assert.deepEqual(parse((m) => { m.lock = { version: '0.2.0', commit: 'abc', tree_sha256: 'f'.repeat(64) }; }).lock, { version: '0.2.0', commit: 'abc', tree_sha256: 'f'.repeat(64) });
  assertRejected(parse((m) => { m.lock = { version: '0.2.0', commit: 'abc' }; }), '.square2/lock.json / lacks required property "tree_sha256"');
});

test('require_reason is kept on the loaded guardrail', () => {
  const res = parseEngine((g) => { g.check = { engine: 'suppressions' }; g.require_reason = true; });
  assert.deepEqual(res.diagnostics, []);
  assert.equal(res.guardrails.find((g) => g.id === ENGINE_ID)?.require_reason, true);
});

test('an absolute scope, a scope that leaves the repository and an exclude with a .. segment are [S2-MODEL]', () => {
  assertRejected(parseEngine((g) => { g.scope = ['/abs/**']; }), '.square2/guardrails.json /guardrails/1/scope/0 must match');
  assertRejected(parseEngine((g) => { g.scope = ['../x/**']; }), '.square2/guardrails.json /guardrails/1/scope/0 must match');
  assertRejected(parseEngine((g) => { g.exclude = ['a/../b']; }), '.square2/guardrails.json /guardrails/1/exclude/0 must match');
});

test('an empty exclude list is valid and kept', () => {
  const res = parseEngine((g) => { g.exclude = []; });
  assert.deepEqual(res.diagnostics, []);
  assert.deepEqual(res.guardrails.find((g) => g.id === ENGINE_ID)?.exclude, []);
  const schema = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  assert.equal(schema.$defs.guardrail.properties.exclude.minItems, undefined);
});

test('the schema refuses wrong types and shapes in guardrails.json and policy.json, each with its pointer', () => {
  const INSTEAD = ' — Instead: fix the entry so that it matches schemas/model.v2.json';
  /** @param {import('../support/model-fixture.mjs').ModelSpec} m */
  const engine = (m) => /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID));
  /** @type {Array<[string, (m: import('../support/model-fixture.mjs').ModelSpec) => void, ((t: Record<string, any>) => void) | null, string]>} */
  const rows = [
    ['an unknown key at the top of guardrails.json', () => {}, (t) => { t.guardrails = formatModelFile({ ...JSON.parse(t.guardrails), colour: 'red' }); },
      '.square2/guardrails.json /colour is not an allowed property'],
    ['a guardrails.json without the list of guardrails', () => {}, (t) => { t.guardrails = formatModelFile({ schema_version: 2 }); },
      '.square2/guardrails.json / lacks required property "guardrails"'],
    ['a guardrails.json whose top is a list', () => {}, (t) => { t.guardrails = formatModelFile([]); },
      '.square2/guardrails.json / must be object (is array)'],
    ['an owner that is a number', (m) => { engine(m).owner = 5; }, null,
      '.square2/guardrails.json /guardrails/1/owner must be string (is integer)'],
    ['an exclude that is a number', (m) => { engine(m).exclude = 3; }, null,
      '.square2/guardrails.json /guardrails/1/exclude must be array (is integer)'],
    ['an engine that is no text', (m) => { engine(m).check.engine = 5; }, null,
      '.square2/guardrails.json /guardrails/1/check must match any of 2 alternatives (/guardrails/1/check/engine must be string (is integer); /guardrails/1/check lacks required property "external")'],
    ['options that are a list', (m) => { engine(m).check.options = []; }, null,
      '.square2/guardrails.json /guardrails/1/check must match any of 2 alternatives (/guardrails/1/check/options must be object (is array); /guardrails/1/check lacks required property "external")'],
    ['approvers that is a text', (m) => { /** @type {any} */ (m.policy).approvers = 'alice'; }, null,
      '.square2/policy.json /approvers must be array (is string)'],
    ['an empty command of the engine ruff', (m) => { /** @type {any} */ (m.policy).engines = { ruff: { command: [] } }; }, null,
      '.square2/policy.json /engines/ruff/command must have at least 1 item(s)'],
  ];
  for (const [name, edit, editTexts, line] of rows) {
    const m = baseModel();
    edit(m);
    const texts = /** @type {Record<string, any>} */ (textsOf(m));
    if (editTexts) editTexts(texts);
    assert.deepEqual(readModelTexts(texts, { today: TODAY }).diagnostics, [`[S2-MODEL] ${line}${INSTEAD}`], name);
  }
});

test('scope and exclude globs with a . segment, outside the repository or not in NFC are refused; ./ and NFC globs load and match', () => {
  /** @param {'scope' | 'exclude'} field @param {string} glob */
  const loadWith = (field, glob) => parseEngine((g) => { g[field] = [glob]; });
  const SCHEMA = ' — Instead: fix the entry so that it matches schemas/model.v2.json';
  const RECORD = ' — Instead: fix the guardrail record; schemas/model.v2.json and docs/reference.md describe it';
  /** @type {Array<['scope' | 'exclude', string]>} */
  const bySchema = [
    ['scope', './apps//café/**'],
    ['scope', 'apps/./x/**'],
    ['scope', 'apps/x/./**'],
    ['scope', '../x/**'],
    ['scope', '/abs/**'],
    ['exclude', 'a/../b'],
    ['exclude', 'apps/./x/**'],
  ];
  for (const [field, glob] of bySchema) {
    const res = loadWith(field, glob);
    assert.equal(res.diagnostics.length, 1, `${field} ${JSON.stringify(glob)}: ${res.diagnostics.join(' | ')}`);
    assert.ok(res.diagnostics[0].startsWith(`[S2-MODEL] .square2/guardrails.json /guardrails/1/${field}/0 must match ^`), res.diagnostics[0]);
    assert.ok(res.diagnostics[0].endsWith(SCHEMA), res.diagnostics[0]);
  }
  for (const field of /** @type {const} */ (['scope', 'exclude'])) {
    assert.deepEqual(loadWith(field, 'apps/café/**').diagnostics, [
      `[S2-MODEL] .square2/guardrails.json guardrail ${ENGINE_ID} ${field} glob "apps/café/**" is not in the composed form of Unicode (NFC), so it matches no path${RECORD}`,
    ]);
  }
  for (const glob of ['./apps/café/**', 'apps/café/**']) {
    const res = loadWith('scope', glob);
    assert.deepEqual(res.diagnostics, [], glob);
    const scope = /** @type {string[]} */ (res.guardrails.find((g) => g.id === ENGINE_ID)?.scope);
    assert.deepEqual(scope, [glob]);
    assert.equal(matchGlob('apps/café/a.ts', scope[0]), true, glob);
    assert.equal(matchGlob('apps/cafe/a.ts', scope[0]), false, glob);
  }
});
