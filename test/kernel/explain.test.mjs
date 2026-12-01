import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { explain, explainGuardrail } from '../../src/kernel/explain.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { EXTERNAL_ID, LAYOUT, TODAY, externalGuardrail } from '../support/model-fixture.mjs';
import { ENGINE_ID, REGISTRY, builtinRecord, cleanup, pipelineRepo, reservedEntry } from '../support/pipeline-repo.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

/** A loaded model with a unit, a zone, a registry, a reserved entry, a store, an owner and one guardrail of each kind. */
async function model() {
  const repo = pipelineRepo({
    reserved: [reservedEntry({ exclude: ['000-readme.sql'] })],
    files: { 'migrations/001-init.sql': 'create table a;\n', 'migrations/000-readme.sql': 'notes\n', 'src/db.ts': 'export {};\n', 'db/schema.sql': 'create table a;\n' },
    edit: (m) => {
      m.guardrails.push({ ...builtinRecord('ARCH-RESERVED'), state: 'observe' }, externalGuardrail(), { ...builtin('ARCH-POLICY'), state: 'proposed', proof: null });
      const arch = /** @type {Record<string, any>} */ (m.architecture);
      arch.stores = [{ id: 'store-main', kind: 'sqlite-file', owner: { unit: 'unit-app', file: 'src/db.ts' }, schema: ['db/*.sql'], writers: ['zone-app-entry'], why: 'the data', decided_by: LAYOUT }];
      arch.owners = [{ id: 'owner-core', who: 'team-core', review_required: ['src/**'], why: 'the core team reviews the application', decided_by: LAYOUT }];
    },
  });
  const loaded = await loadModel(repo.root, { today: TODAY });
  assert.deepEqual(loaded.diagnostics, []);
  return loaded;
}

const MODEL = await model();

test('explain: a path in a unit and a zone, with its owner and the guardrails whose scope covers it', () => {
  const { explanation, lines } = explain(MODEL, './src/app.ts');
  assert.equal(explanation.path, 'src/app.ts');
  assert.equal(explanation.unit?.id, 'unit-app');
  assert.deepEqual(explanation.zones.map((z) => z.id), ['zone-app-entry']);
  assert.deepEqual(explanation.guardrails.map((g) => g.id), [ENGINE_ID]);
  assert.deepEqual(lines, [
    'path src/app.ts',
    'unit unit-app (package, layer lib, runtime shared, language ts) at src',
    '  the application',
    '  layer lib may import: nothing else',
    'zone zone-app-entry (role entry, unit unit-app): its entry',
    'review required by owner owner-core (team-core): the core team reviews the application',
    `guardrail ${ENGINE_ID} (enforce): Application code does not import the vendor package.`,
  ]);
  const store = explain(MODEL, 'src/db.ts');
  assert.deepEqual(store.explanation.stores, [{ id: 'store-main', kind: 'sqlite-file', as: 'owner' }]);
  assert.ok(explain(MODEL, 'db/schema.sql').lines.includes('schema of store store-main (sqlite-file)'));
});

test('explain: a registry output is regenerated, not edited; a source names the generate command', () => {
  const out = explain(MODEL, 'out/item-0.txt');
  assert.deepEqual(out.explanation.registries, [{ id: 'reg-items', as: 'output' }]);
  assert.ok(out.lines.includes('output of registry reg-items: regenerated, not edited (run square2 generate)'), out.lines.join('\n'));
  assert.ok(explain(MODEL, 'gen/items.mjs').lines.includes('source of registry reg-items: after a change run square2 generate'));
});

test('explain: a reserved file and an excluded one', () => {
  const r = explain(MODEL, 'migrations/001-init.sql');
  assert.deepEqual(r.explanation.reserved.map((x) => [x.id, x.excluded]), [['migration', false]]);
  assert.ok(r.lines.includes('reserved file migration (^([0-9]{3})-[a-z]+[.]sql$ in migrations): feeds the migration runner'), r.lines.join('\n'));
  assert.ok(explain(MODEL, 'migrations/000-readme.sql').lines.includes('excluded from reserved file migration (migrations)'));
});

test('explain: a path outside every unit, a path that does not exist, and a path outside the repository', () => {
  const { explanation, lines } = explain(MODEL, 'docs/missing.md');
  assert.equal(explanation.unit, null);
  assert.deepEqual(lines, ['path docs/missing.md', 'unit none (no unit of the architecture contains this path)', 'guardrails none (no guardrail scope covers this path)']);
  assert.ok(explain(MODEL, 'journeys/a.md').lines.includes('journeys location (planned): a journey file'));
  for (const outside of ['../elsewhere', '/etc/passwd', 'C:/x', '']) {
    assert.throws(() => explain(MODEL, outside), (err) => err instanceof ToolError && err.code === 'S2-USAGE', outside);
  }
  assert.equal(explain({ ...MODEL, architecture: null }, 'src/app.ts').explanation.unit, null);
});

test('explainGuardrail: state, law, proof and instead of each kind', () => {
  const engine = explainGuardrail(MODEL, ENGINE_ID);
  assert.deepEqual(engine.lines, [
    `guardrail ${ENGINE_ID} (engine, enforce)`,
    'law Application code does not import the vendor package.',
    'proof decision docs/decisions.md#no-vendor',
    'instead import the port in src/ports instead',
    'check engine pattern',
    'scope src/**',
    'runs in check: yes',
  ]);
  const registry = explainGuardrail(MODEL, REGISTRY);
  assert.equal(registry.explanation.check, 'built-in registries');
  assert.ok(registry.lines.includes(`guardrail ${REGISTRY} (builtin, enforce)`) && registry.lines.includes('runs in check: yes'));
  const reserved = explainGuardrail(MODEL, 'ARCH-RESERVED');
  assert.equal(reserved.explanation.state, 'observe');
  assert.equal(reserved.explanation.planned, true);
  const policy = explainGuardrail(MODEL, 'ARCH-POLICY');
  assert.deepEqual([policy.explanation.check, policy.explanation.planned, policy.lines[2]], ['judge (not run by check)', false, 'proof none']);
  const external = explainGuardrail(MODEL, EXTERNAL_ID);
  assert.deepEqual(external.lines, [
    `guardrail ${EXTERNAL_ID} (external, enforce)`,
    'law The unit tests pass before a change lands.',
    'proof decision docs/decisions.md#tests-run',
    'instead none',
    'check external test: npm test',
    'runs in check: no',
  ]);
  assert.throws(() => explainGuardrail(MODEL, 'S2-NOPE'), (err) => err instanceof ToolError && err.code === 'S2-USAGE');
});

test('explain: a path with a control character or a character that changes the text direction is S2-USAGE', () => {
  for (const ch of ['\u061c', '\u0000', '\n', '\u001f', '\u007f', '\u0085', '\u009f', '\u2028', '\u2029', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069']) {
    assert.throws(() => explain(MODEL, `src/a${ch}b.ts`), (err) => err instanceof ToolError && err.code === 'S2-USAGE', JSON.stringify(ch));
  }
  assert.equal(explain(MODEL, 'src/café.ts').explanation.path, 'src/café.ts');
});
