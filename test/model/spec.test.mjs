import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runs } from '../../src/model/guardrails.mjs';
import { loadModel } from '../../src/model/load.mjs';
import {
  ANCHORS, BUILTIN_ID, ENGINE_ID, EXTERNAL_ID, TODAY,
  cleanup, createRepo, engineGuardrail, externalGuardrail, linesWith, withArchitecture,
} from '../support/model-fixture.mjs';

after(cleanup);

const LINE = /^\[S2-MODEL\] [^\n]+ — Instead: [^\n]+$/;

/** @param {string} root */
const load = (root) => loadModel(root, { today: TODAY });

/**
 * @param {string[]} diagnostics
 * @param {string[]} needles every needle must be on one line
 * @returns {string} the line
 */
function oneLineWith(diagnostics, needles) {
  const hits = diagnostics.filter((d) => needles.every((n) => d.includes(n)));
  assert.ok(hits.length >= 1, `no line with ${needles.join(' + ')} in:\n${diagnostics.join('\n')}`);
  for (const d of diagnostics) assert.match(d, /^\[S2-[A-Z]+\] [^\n]+ — Instead: [^\n]+$/);
  return /** @type {string} */ (hits[0]);
}

test('the base model is valid', async () => {
  const repo = createRepo();
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.guardrails.map((g) => g.id), [BUILTIN_ID, ENGINE_ID, EXTERNAL_ID]);
  assert.match(model.digest, /^[0-9a-f]{64}$/);
  assert.equal(model.root, repo.root);
});

test('Extra file: .square2/extra.json beside the model files changes nothing', async () => {
  const repo = createRepo();
  const before = await load(repo.root);
  repo.put('.square2/extra.json', '// not even JSON\n{ "policy": 1 }\n');
  repo.commit('extra');
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  assert.equal(model.digest, before.digest);
  assert.deepEqual(model, { ...before });
});

test('No policy file: [S2-MODEL] names the missing file', async () => {
  const repo = createRepo();
  repo.remove('.square2/policy.json');
  const model = await load(repo.root);
  const line = oneLineWith(model.diagnostics, ['.square2/policy.json', 'is missing']);
  assert.match(line, LINE);
});

test('Comment in a model file: [S2-MODEL] names policy.json', async () => {
  const repo = createRepo();
  const text = JSON.stringify(repo.model.policy, null, 2);
  repo.put('.square2/policy.json', `// the policy\n${text}\n`);
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, ['.square2/policy.json', 'cannot be read as JSON']), LINE);
});

test('Records out of order: [S2-MODEL] says that the file is not in canonical form', async () => {
  const repo = createRepo();
  const reversed = [...repo.model.guardrails].reverse();
  repo.put('.square2/guardrails.json', `${JSON.stringify({ schema_version: 2, guardrails: reversed }, null, 2)}\n`);
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, ['.square2/guardrails.json', 'is not in canonical form', 'sorted by id']), LINE);
});

test('canonical form: indentation, a missing final newline and CRLF are [S2-MODEL]', async () => {
  const repo = createRepo();
  for (const text of [JSON.stringify(repo.model.policy) + '\n', JSON.stringify(repo.model.policy, null, 2), JSON.stringify(repo.model.policy, null, 4) + '\n', JSON.stringify(repo.model.policy, null, 2).replace(/\n/g, '\r\n') + '\r\n']) {
    repo.put('.square2/policy.json', text);
    const model = await load(repo.root);
    oneLineWith(model.diagnostics, ['.square2/policy.json', 'is not in canonical form']);
  }
});

test('Same id in both files: [S2-MODEL] names the id and both files', async () => {
  const repo = createRepo((m) => { m.generated = [engineGuardrail()]; });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, [ENGINE_ID, '.square2/guardrails.json', '.square2/guardrails.generated.json']), LINE);
});

test('Reserved prefix: an engine guardrail ARCH-MINE is [S2-MODEL] naming the id', async () => {
  const repo = createRepo((m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === ENGINE_ID));
    g.id = 'ARCH-MINE';
    m.files['.square2/fixtures/ARCH-MINE/bad/a.ts'] = 'x\n';
    m.files['.square2/fixtures/ARCH-MINE/good/a.ts'] = 'x\n';
  });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, ['ARCH-MINE', 'prefix ARCH-']), LINE);
});

test('Proposed guardrail: the model is valid and the guardrail does not run', async () => {
  const repo = createRepo((m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === ENGINE_ID));
    g.state = 'proposed';
    g.proof = null;
    delete m.files[`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`];
    delete m.files[`.square2/fixtures/${ENGINE_ID}/good/src/a.ts`];
    m.files['src/vendor-use.ts'] = "import x from 'vendor';\n";
  });
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  const g = /** @type {import('../../src/model/guardrails.mjs').Guardrail} */ (model.guardrails.find((x) => x.id === ENGINE_ID));
  assert.equal(runs(g), false);
  assert.deepEqual(model.guardrails.filter(runs).map((x) => x.id), [BUILTIN_ID, EXTERNAL_ID]);
});

test('Old switch: the key enabled is [S2-MODEL] naming the key', async () => {
  const repo = createRepo((m) => { /** @type {Record<string, any>} */ (m.guardrails[1]).enabled = true; });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, ['.square2/guardrails.json', '/enabled', 'is not an allowed property']), LINE);
});

test('Missing fixture: a guardrail in observe without its bad directory is [S2-MODEL] naming the id and the directory', async () => {
  const repo = createRepo((m) => {
    /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === ENGINE_ID)).state = 'observe';
    delete m.files[`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`];
  });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, [ENGINE_ID, `.square2/fixtures/${ENGINE_ID}/bad`]), LINE);
  assert.equal(linesWith(model.diagnostics, `${ENGINE_ID}/good`).length, 0);
  rmSync(join(repo.root, `.square2/fixtures/${ENGINE_ID}/good`), { recursive: true });
  oneLineWith((await load(repo.root)).diagnostics, [ENGINE_ID, `.square2/fixtures/${ENGINE_ID}/good`]);
});

test('No record for registries: the architecture declares registries and the model is valid without ARCH-REGISTRY', async () => {
  const repo = createRepo(withArchitecture);
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  assert.equal(model.architecture?.registries.length, 1);
  assert.equal(model.guardrails.some((g) => g.id === 'ARCH-REGISTRY'), false);
});

test('Unknown built-in id: ARCH-NEW of kind builtin is [S2-MODEL] naming the id', async () => {
  const repo = createRepo((m) => { /** @type {Record<string, any>} */ (m.guardrails[0]).id = 'ARCH-NEW'; });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, ['ARCH-NEW', 'no built-in id']), LINE);
});

test('External guardrail in enforce: valid, runs, and is never an engine', async () => {
  const repo = createRepo((m) => { m.guardrails = m.guardrails.filter((g) => g.id === EXTERNAL_ID); });
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  const [g] = model.guardrails;
  assert.equal(g?.state, 'enforce');
  assert.equal(g?.kind, 'external');
  assert.equal(g && runs(g), true);
  assert.equal(g?.check && 'engine' in g.check, false);
  assert.equal(g?.scope, undefined);
});

test('Decision proof: a guardrail in enforce with only a valid decision proof is accepted', async () => {
  const repo = createRepo((m) => { m.guardrails = [engineGuardrail()]; });
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.guardrails[0]?.proof, { kind: 'decision', anchor: `${ANCHORS}#no-vendor` });
});

test('No proof: a guardrail in observe with proof null is [S2-MODEL] naming the id', async () => {
  const repo = createRepo((m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === EXTERNAL_ID));
    g.state = 'observe';
    g.proof = null;
  });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, [EXTERNAL_ID, 'without a proof']), LINE);
});

test('Proposed without proof: the model is valid', async () => {
  const repo = createRepo((m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === EXTERNAL_ID));
    g.state = 'proposed';
    g.proof = null;
  });
  assert.deepEqual((await load(repo.root)).diagnostics, []);
});

test('Report for another commit: [S2-MODEL] names the id and the report', async () => {
  const repo = createRepo();
  const first = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/bad.ts', "import x from 'vendor';\n");
  const second = repo.commit('violation');
  const replay = '.square2/replay/S2-NO-VENDOR.json';
  repo.put(replay, `${JSON.stringify({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: first, fires: true }, parent: { sha: null, fires: false } }, null, 2)}\n`);
  const guardrails = repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof: { kind: 'failure', commit: second.slice(0, 12), replay } } : g));
  repo.write('guardrails', { schema_version: 2, guardrails });
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, [ENGINE_ID, replay, 'replays another commit']), LINE);
});

test('Anchor line removed: [S2-MODEL] names the id and the anchor', async () => {
  const repo = createRepo();
  repo.put(ANCHORS, repo.model.files[ANCHORS].replace('<a id="no-vendor"></a>\n', ''));
  const model = await load(repo.root);
  assert.match(oneLineWith(model.diagnostics, [ENGINE_ID, `${ANCHORS}#no-vendor`, '<a id="no-vendor"></a>']), LINE);
});

test('Record moved between files: the digest is the same', async () => {
  const repo = createRepo();
  const before = await load(repo.root);
  const moved = repo.model.guardrails.find((g) => g.id === EXTERNAL_ID);
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.filter((g) => g.id !== EXTERNAL_ID) });
  repo.write('generated', { schema_version: 2, guardrails: [moved] });
  const after = await load(repo.root);
  assert.deepEqual(after.diagnostics, []);
  assert.equal(after.digest, before.digest);
  assert.deepEqual(after.guardrails, before.guardrails);
});

test('converted line ends of a model file are [S2-EOL], not a canonical-form line', async () => {
  const repo = createRepo();
  repo.git(['config', 'core.autocrlf', 'true']);
  rmSync(join(repo.root, '.square2/policy.json'));
  repo.git(['-c', 'core.autocrlf=true', 'checkout', '--', '.square2/policy.json']);
  const model = await load(repo.root);
  assert.ok(model.diagnostics.some((d) => d.startsWith('[S2-EOL] .square2/policy.json ')), model.diagnostics.join('\n'));
  assert.equal(linesWith(model.diagnostics, 'canonical').length, 0, model.diagnostics.join('\n'));
});

test('diagnostics are sorted and every line is one line', async () => {
  const repo = createRepo((m) => {
    /** @type {Record<string, any>} */ (m.guardrails[0]).id = 'ARCH-NEW';
    /** @type {Record<string, any>} */ (m.guardrails[2]).proof = null;
    /** @type {Record<string, any>} */ (m.guardrails[1]).law = 'two\nlines';
  });
  const { diagnostics } = await load(repo.root);
  assert.ok(diagnostics.length >= 3, diagnostics.join('\n'));
  assert.deepEqual(diagnostics, [...diagnostics].sort());
  for (const d of diagnostics) assert.match(d, LINE);
});

test('outside a git work tree the model is not judged', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'square2-nogit-'));
  try {
    mkdirSync(join(dir, '.square2'));
    writeFileSync(join(dir, '.square2/policy.json'), '{}\n');
    const model = await load(dir);
    oneLineWith(model.diagnostics, ['is not inside a git work tree']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the external guardrail fixture needs no fixture directory', async () => {
  const repo = createRepo((m) => { m.guardrails = [externalGuardrail()]; delete m.files[`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`]; });
  assert.deepEqual((await load(repo.root)).diagnostics, []);
});
