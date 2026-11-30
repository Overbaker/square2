import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isOverWideScope, parseApprovals, parseBaseline, parseExceptions } from '../../src/model/evidence.mjs';
import { guardrailProblems } from '../../src/model/guardrails.mjs';
import { MODEL_FILES, formatModelFile, loadModel, loadModelAt, modelDigest, readModelTexts } from '../../src/model/load.mjs';
import { hasMarkerLine } from '../../src/model/proof.mjs';
import {
  ANCHORS, BUILTIN_ID, ENGINE_ID, EXTERNAL_ID, TODAY,
  baseArchitecture, baseModel, cleanup, createRepo, engineGuardrail, git, modelTexts, tempDir, withArchitecture,
} from '../support/model-fixture.mjs';

after(cleanup);

const REPLAY = `.square2/replay/${ENGINE_ID}.json`;

/** @param {string} root */
const load = (root) => loadModel(root, { today: TODAY });

/**
 * @param {import('../support/model-fixture.mjs').ModelSpec} m
 * @returns {import('../../src/model/load.mjs').ModelTexts}
 */
function textsOf(m) {
  const t = modelTexts(m);
  return Object.fromEntries(Object.entries(MODEL_FILES).map(([k, path]) => [k, t[path] ?? null]));
}

/** @param {(m: import('../support/model-fixture.mjs').ModelSpec) => void} [edit] */
function parse(edit) {
  const m = baseModel();
  if (edit) edit(m);
  return readModelTexts(textsOf(m), { today: TODAY });
}

/** @param {import('../support/model-fixture.mjs').ModelSpec} m */
const engineOf = (m) => /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID));

/**
 * @param {string[]} lines
 * @param {string[]} needles
 */
function assertLine(lines, needles) {
  assert.ok(lines.some((l) => needles.every((n) => l.includes(n))), `${needles.join(' + ')} not in\n${lines.join('\n')}`);
  for (const l of lines) assert.match(l, /^\[S2-[A-Z]+\] [^\n]+ — Instead: [^\n]+$/);
}

/** @param {unknown} report */
const canonical = (report) => `${JSON.stringify(report, null, 2)}\n`;

/**
 * A repository whose HEAD is c3: c1 (the model), c2 (a violation), c3 (its fix), with a failure
 * proof of the engine guardrail on c2 and a staged replay report.
 * @param {(report: Record<string, any>, shas: Record<string, string>) => string} [reportText]
 */
function failureRepo(reportText) {
  const repo = createRepo();
  const c1 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/bad.ts', "import x from 'vendor';\n");
  const c2 = repo.commit('violation');
  repo.remove('src/bad.ts');
  const c3 = repo.commit('fix');
  const report = { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c2, fires: true }, parent: { sha: c1, fires: false } };
  repo.put(REPLAY, reportText ? reportText(report, { c1, c2, c3 }) : canonical(report));
  setProof(repo, { kind: 'failure', commit: c2.slice(0, 12), replay: REPLAY });
  return { repo, shas: { c1, c2, c3 } };
}

/**
 * @param {ReturnType<typeof createRepo>} repo
 * @param {unknown} proof
 */
function setProof(repo, proof) {
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof } : g)) });
}

test('No proof at a revision: a running guardrail without a proof is a record rule, in readModelTexts, at a revision, outside git, and once in loadModel', async () => {
  const noProof = (/** @type {string} */ state) => (/** @type {import('../support/model-fixture.mjs').ModelSpec} */ m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === EXTERNAL_ID));
    g.state = state;
    g.proof = null;
  };
  assertLine(parse(noProof('observe')).diagnostics, [EXTERNAL_ID, 'is in observe without a proof']);
  assert.deepEqual(parse(noProof('proposed')).diagnostics, []);
  assert.deepEqual(guardrailProblems(/** @type {any} */ ({ ...engineGuardrail(), proof: null })), [`guardrail ${ENGINE_ID} is in enforce without a proof`]);

  const running = createRepo(noProof('enforce'));
  const at = await loadModelAt(running.root, 'HEAD', { today: TODAY });
  assertLine(at.model?.diagnostics ?? [], [EXTERNAL_ID, 'is in enforce without a proof']);
  const lines = (await load(running.root)).diagnostics.filter((l) => l.includes('without a proof'));
  assert.equal(lines.length, 1, lines.join('\n'));

  const proposed = createRepo(noProof('proposed'));
  assert.deepEqual((await loadModelAt(proposed.root, 'HEAD', { today: TODAY })).model?.diagnostics, []);

  const dir = tempDir('square2-nogit-');
  const m = baseModel();
  noProof('enforce')(m);
  for (const [path, text] of Object.entries(modelTexts(m))) {
    if (!path.startsWith('.square2/')) continue;
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  assertLine((await load(dir)).diagnostics, [EXTERNAL_ID, 'is in enforce without a proof']);
});

test('malformed globs of the policy and the review are [S2-MODEL], in loadModel and at a revision, and nothing throws', async () => {
  /** @type {Array<[string, string, (m: import('../support/model-fixture.mjs').ModelSpec) => void]>} */
  const cases = [
    ['.square2/policy.json', 'protected glob "src/[z-a]*" is malformed', (m) => { m.policy.protected = ['src/[z-a]*']; }],
    ['.square2/policy.json', 'anchors glob "docs/[z-a].md" is malformed', (m) => { m.policy.anchors = [ANCHORS, 'docs/[z-a].md']; }],
    ['.square2/policy.json', 'generated glob "src/[z-a].ts" is malformed', (m) => { m.policy.generated = ['src/[z-a].ts']; }],
    ['.square2/review.json', 'exclude glob "src/[z-a].ts" is malformed', (m) => { m.review = { schema_version: 2, exclude: ['src/[z-a].ts'] }; }],
    ['.square2/review.json', 'risk_paths glob "src/[z-a].ts" is malformed', (m) => { m.review = { schema_version: 2, risk_paths: ['src/[z-a].ts'] }; }],
  ];
  for (const [file, needle, edit] of cases) {
    const repo = createRepo(edit);
    assertLine((await load(repo.root)).diagnostics, [`[S2-MODEL] ${file} ${needle}: `]);
    assertLine((await loadModelAt(repo.root, 'HEAD', { today: TODAY })).model?.diagnostics ?? [], [`[S2-MODEL] ${file} ${needle}: `]);
  }
});

test('a scope that does not compile is malformed; one without a literal in some alternative is too wide; narrow scopes stay', () => {
  const guardrails = [{ id: 'S2-DEP-VENDOR', state: 'enforce' }];
  const base = { id: 'E-1', guardrail: 'S2-DEP-VENDOR', reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-12-01' };
  const run = (/** @type {string} */ scope) => parseExceptions(JSON.stringify({ schema_version: 2, exceptions: [{ ...base, scope }] }), { guardrails, today: TODAY, maxTtlDays: 90 });
  assert.ok(run('src/[z-a].ts').problems.some((p) => p.includes('scope "src/[z-a].ts" is malformed: ')), run('src/[z-a].ts').problems.join('|'));
  for (const scope of [
    '{**,x}', '{**}', '[!x]*/**', '**', '*', '**/*', './**', '*/**', '/**', '**/*.*',
    '**/[!s]*', '**/[^s]*', '[!s]*/**', '{[!s]*,s[!q]*}/**', '[!z]*/[!z]*/[!z]*/**', '**/*.[a-z][a-z]?',
    '{**}/', '{**}/.', '{**,x}\\', '[!x]*\\**', '{**}\\**',
  ]) {
    assert.ok(run(scope).problems.some((p) => p.includes('is too wide')), `${scope}: ${run(scope).problems.join('|')}`);
  }
  for (const scope of ['**/*.ts', 'src/**', '*.md', 'square2-*/**', './src/**']) {
    assert.equal(isOverWideScope(scope), false, scope);
    assert.deepEqual(run(scope).problems, [], scope);
  }
  assert.equal(isOverWideScope('{**}/'), true);
  assert.equal(isOverWideScope('[!x]*\\**'), true);
});

test('globs, paths, watched values and anchors refuse white space at the ends, control characters and bad segments', () => {
  const badGlobs = [' src/**', 'src/** ', 'src/\u0001x'];
  const badPaths = ['C:/x', 'a//b', 'docs/', '   ', 'a\u0001b', './x', '/x', 'a/../b', ' x', 'x '];
  /** @type {Array<[string, string, (m: import('../support/model-fixture.mjs').ModelSpec, v: string) => void, string[]]>} */
  const fields = [
    ['guardrails', '/scope/0', (m, v) => { engineOf(m).scope = [v]; }, badGlobs],
    ['guardrails', '/exclude/0', (m, v) => { engineOf(m).exclude = [v]; }, badGlobs],
    ['policy', '/protected/0', (m, v) => { m.policy.protected = [v]; }, badGlobs],
    ['policy', '/generated/0', (m, v) => { m.policy.generated = [v]; }, badGlobs],
    ['policy', '/anchors/0', (m, v) => { m.policy.anchors = [v]; }, badGlobs],
    ['policy', '/watched/0', (m, v) => { m.policy.watched = [v]; }, ['../x.json#/a', '/etc/x#/a', 'a//b.json#/x', ' a.json#/x', 'C:/a.json#/x']],
    ['policy', '/vendored_path', (m, v) => { m.policy.vendored_path = v; }, badPaths],
    ['policy', '/enforcement_file', (m, v) => { m.policy.enforcement_file = v; }, badPaths],
    ['policy', '/engines/eslint/config', (m, v) => { m.policy.engines = { eslint: { config: v } }; }, badPaths],
    ['architecture', '/zones/0/paths/0', (m, v) => { /** @type {any} */ (m.architecture).zones[0].paths = [v]; }, badGlobs],
    ['architecture', '/layers/0/decided_by', (m, v) => { /** @type {any} */ (m.architecture).layers[0].decided_by = v; }, [`${ANCHORS}#`, ANCHORS, '../d.md#x', ` ${ANCHORS}#x`]],
  ];
  for (const [key, pointer, edit, values] of fields) {
    for (const value of values) {
      const res = parse((m) => {
        m.architecture = baseArchitecture().architecture;
        edit(m, value);
      });
      const file = MODEL_FILES[/** @type {keyof typeof MODEL_FILES} */ (key)];
      assert.ok(res.diagnostics.some((d) => d.startsWith(`[S2-MODEL] ${file} `) && d.includes(pointer) && d.includes('must match')), `${key} ${pointer} ${JSON.stringify(value)}:\n${res.diagnostics.join('\n')}`);
    }
  }
  const ok = parse((m) => {
    m.architecture = baseArchitecture().architecture;
    m.policy.watched = ['package.json#/scripts'];
    m.policy.enforcement_file = 'AGENTS.md';
    m.policy.vendored_path = 'tools/square2';
    m.policy.engines = { eslint: { config: 'eslint.config.mjs' } };
    m.policy.anchors = [ANCHORS, 'docs/Decision Record.md'];
  });
  assert.deepEqual(ok.diagnostics, []);
});

test('a fixture directory counts only when git lists a file below it', async () => {
  const outside = tempDir('square2-outside-');
  writeFileSync(join(outside, 'a.ts'), "import x from 'vendor';\n");
  const linked = createRepo();
  linked.remove(`.square2/fixtures/${ENGINE_ID}/bad`);
  symlinkSync(outside, join(linked.root, `.square2/fixtures/${ENGINE_ID}/bad`));
  assertLine((await load(linked.root)).diagnostics, [ENGINE_ID, `.square2/fixtures/${ENGINE_ID}/bad`]);

  const empty = createRepo();
  empty.remove(`.square2/fixtures/${ENGINE_ID}/good`);
  mkdirSync(join(empty.root, `.square2/fixtures/${ENGINE_ID}/good`), { recursive: true });
  assertLine((await load(empty.root)).diagnostics, [ENGINE_ID, `.square2/fixtures/${ENGINE_ID}/good`]);

  const ignored = createRepo();
  ignored.remove(`.square2/fixtures/${ENGINE_ID}/good`);
  ignored.put('.gitignore', '*.ignored\n');
  mkdirSync(join(ignored.root, `.square2/fixtures/${ENGINE_ID}/good`), { recursive: true });
  writeFileSync(join(ignored.root, `.square2/fixtures/${ENGINE_ID}/good/a.ignored`), 'x\n');
  assertLine((await load(ignored.root)).diagnostics, [ENGINE_ID, `.square2/fixtures/${ENGINE_ID}/good`]);
});

test('Model directory is a link: .square2 is not a directory; a fixed file that git does not list is not read; only a missing file is absent', async () => {
  const linkedDir = createRepo();
  const copy = join(tempDir('square2-copy-'), 'square2');
  cpSync(join(linkedDir.root, '.square2'), copy, { recursive: true });
  rmSync(join(linkedDir.root, '.square2'), { recursive: true });
  symlinkSync(copy, join(linkedDir.root, '.square2'));
  const lines = (await load(linkedDir.root)).diagnostics;
  assertLine(lines, ['[S2-MODEL] .square2 is not a directory']);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.equal(lines.some((l) => l.includes('is missing')), false, lines.join('\n'));

  const ignored = createRepo();
  ignored.put('.gitignore', '.square2/review.json\n');
  writeFileSync(join(ignored.root, '.square2/review.json'), formatModelFile({ schema_version: 2, nope: true }));
  const ignoredModel = await load(ignored.root);
  assertLine(ignoredModel.diagnostics, ['[S2-MODEL] .square2/review.json is ignored by git or is no regular file inside the repository']);
  assert.equal(ignoredModel.diagnostics.some((l) => l.includes('/nope')), false);
  assert.equal(ignoredModel.review, null);

  const link = createRepo();
  link.put('docs/review.json', formatModelFile({ schema_version: 2, language: 'en' }));
  symlinkSync('../docs/review.json', join(link.root, '.square2/review.json'));
  link.git(['add', '--', '.square2/review.json']);
  const linkModel = await load(link.root);
  assertLine(linkModel.diagnostics, ['[S2-MODEL] .square2/review.json is not a regular file']);
  assert.equal(linkModel.review, null);

  const text = createRepo();
  text.put('.square2/review.json', 'not-a-file');
  const textLines = (await load(text.root)).diagnostics;
  assertLine(textLines, ['[S2-MODEL] .square2/review.json cannot be read as JSON']);
  assert.equal(textLines.some((l) => l.includes('is not a regular file') || l.includes('is ignored by git')), false, textLines.join('\n'));
});

test('JSON that nests deeper than 64 levels is [S2-MODEL]; nothing recursive runs on it', async () => {
  const deepArrays = `${'['.repeat(50000)}${']'.repeat(50000)}`;
  const deepObjects = `${'{"a":'.repeat(2000)}1${'}'.repeat(2000)}`;
  for (const deep of [deepArrays, deepObjects]) {
    const m = baseModel();
    const texts = textsOf(m);
    const guardrails = String(texts.guardrails).replace('"pattern": "from .vendor."', `"pattern": "from .vendor.", "x": ${deep}`);
    const res = readModelTexts({ ...texts, guardrails }, { today: TODAY });
    assertLine(res.diagnostics, ['[S2-MODEL] .square2/guardrails.json nests deeper than 64 levels']);
    for (const key of ['baseline', 'exceptions', 'approvals', 'lock', 'architecture', 'review']) {
      const r = readModelTexts({ ...texts, [key]: deep }, { today: TODAY });
      assertLine(r.diagnostics, [`[S2-MODEL] ${MODEL_FILES[/** @type {keyof typeof MODEL_FILES} */ (key)]} nests deeper than 64 levels`]);
    }
    assert.ok(parseBaseline(deep).problems.includes('nests deeper than 64 levels'));
    assert.ok(parseApprovals(deep).problems.includes('nests deeper than 64 levels'));
    assert.ok(parseExceptions(deep, { guardrails: [], today: TODAY, maxTtlDays: 90 }).problems.includes('nests deeper than 64 levels'));

    const repo = createRepo();
    repo.put('.square2/guardrails.json', guardrails);
    assertLine((await load(repo.root)).diagnostics, ['[S2-MODEL] .square2/guardrails.json nests deeper than 64 levels']);
  }
  /** @type {unknown} */
  let value = 1;
  for (let i = 0; i < 50000; i++) value = [value];
  assert.throws(() => formatModelFile(value), /64 levels/);
  let object = /** @type {unknown} */ (1);
  for (let i = 0; i < 2000; i++) object = { a: object };
  assert.throws(() => formatModelFile({ check: { options: object } }), /64 levels/);

  const { repo } = failureRepo(() => deepObjects);
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, `replay ${REPLAY} nests deeper than 64 levels`]);
});

test('a number that is not finite is [S2-MODEL] and the digest still works', () => {
  const texts = textsOf(baseModel());
  const res = readModelTexts({ ...texts, policy: String(texts.policy).replace('"max_exception_ttl_days": 90', '"max_exception_ttl_days": 1e400') }, { today: TODAY });
  assertLine(res.diagnostics, ['[S2-MODEL] .square2/policy.json holds a number that is not finite']);
  assert.match(modelDigest(res), /^[0-9a-f]{64}$/);
  assert.equal(modelDigest(res), modelDigest({ policy: {}, guardrails: res.guardrails, architecture: null }));
});

test('Key written twice: every fixed file is in canonical form, so the second key is never accepted', async () => {
  const approval = { id: 'A-1', approver: 'approver-one', date: '2026-11-30', reason: 'agreed', adr: 'ADR-3', policy_digest: 'a'.repeat(64) };
  const exception = { id: 'E-1', guardrail: ENGINE_ID, scope: 'src/legacy/**', reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-12-01' };
  const m = baseModel();
  m.approvals = { schema_version: 2, approvals: [approval] };
  m.exceptions = { schema_version: 2, exceptions: [exception] };
  m.baseline = { schema_version: 2, entries: [] };
  m.lock = { version: '0.2.0', commit: 'abc1234', tree_sha256: 'f'.repeat(64) };
  const texts = textsOf(m);
  assert.deepEqual(readModelTexts(texts, { today: TODAY }).diagnostics, []);

  const twoDigests = String(texts.approvals).replace(`"policy_digest": "${'a'.repeat(64)}"`, `"policy_digest": "${'a'.repeat(64)}",\n      "policy_digest": "${'b'.repeat(64)}"`);
  const a = readModelTexts({ ...texts, approvals: twoDigests }, { today: TODAY });
  assertLine(a.diagnostics, ['[S2-MODEL] .square2/approvals.json is not in canonical form']);

  const twoScopes = String(texts.exceptions).replace('"scope": "src/legacy/**",', '"scope": "src/legacy/**",\n      "scope": "src/**",');
  assertLine(readModelTexts({ ...texts, exceptions: twoScopes }, { today: TODAY }).diagnostics, ['[S2-MODEL] .square2/exceptions.json is not in canonical form']);

  for (const key of ['baseline', 'lock', 'approvals', 'exceptions']) {
    const compact = JSON.stringify(JSON.parse(String(texts[/** @type {keyof typeof texts} */ (key)])));
    assertLine(readModelTexts({ ...texts, [key]: compact }, { today: TODAY }).diagnostics, [`${MODEL_FILES[/** @type {keyof typeof MODEL_FILES} */ (key)]} is not in canonical form`]);
  }

  const { repo } = failureRepo((report) => canonical(report).replace('"fires": false', '"fires": false,\n    "fires": true'));
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, `replay ${REPLAY} is not in canonical form`]);
});

test('at a revision, an entry that is not a regular file is [S2-MODEL] and its content is not used', async () => {
  const link = createRepo();
  symlinkSync('{"schema_version":2,"exceptions":[]}', join(link.root, '.square2/exceptions.json'));
  link.git(['add', '--', '.square2/exceptions.json']);
  link.commit('link');
  const at = await loadModelAt(link.root, 'HEAD', { today: TODAY });
  assert.equal(at.present, true);
  assert.deepEqual(at.model?.diagnostics, ['[S2-MODEL] .square2/exceptions.json is not a regular file — Instead: make it a regular file that git tracks or may track, inside the repository']);

  const dir = createRepo();
  dir.put('.square2/guardrails.generated.json/x.json', '{}\n');
  dir.commit('dir');
  assertLine((await loadModelAt(dir.root, 'HEAD', { today: TODAY })).model?.diagnostics ?? [], ['[S2-MODEL] .square2/guardrails.generated.json is not a regular file']);

  const policy = createRepo();
  policy.put('.square2/policy.real.json', readFileSync(join(policy.root, '.square2/policy.json'), 'utf8'));
  policy.remove('.square2/policy.json');
  symlinkSync('policy.real.json', join(policy.root, '.square2/policy.json'));
  policy.git(['add', '--', '.square2/policy.json']);
  policy.commit('policy link');
  const linked = await loadModelAt(policy.root, 'HEAD', { today: TODAY });
  assert.equal(linked.present, true);
  assertLine(linked.model?.diagnostics ?? [], ['[S2-MODEL] .square2/policy.json is not a regular file']);
  assert.equal(linked.model?.diagnostics.some((l) => l.includes('is missing')), false);
});

test('Anchor inside a code block: a marker counts only outside a fenced block, at the first column', async () => {
  const marker = '<a id="x"></a>';
  assert.equal(hasMarkerLine(`# T\n\n${marker}\n`, marker), true);
  assert.equal(hasMarkerLine(`${marker}  \n`, marker), true);
  assert.equal(hasMarkerLine(`   ${marker}  \n`, marker), false);
  assert.equal(hasMarkerLine(`    ${marker}\n`, marker), false);
  assert.equal(hasMarkerLine(`\`\`\`md\n${marker}\n\`\`\`\n`, marker), false);
  assert.equal(hasMarkerLine(`~~~\n${marker}\n~~~\n`, marker), false);
  assert.equal(hasMarkerLine(`\`\`\`\ncode\n\`\`\`\n${marker}\n`, marker), true);
  assert.equal(hasMarkerLine(`~~~~\n~~~\n${marker}\n~~~~\n`, marker), false);
  assert.equal(hasMarkerLine(`see ${marker}\n`, marker), false);
  assert.equal(hasMarkerLine(`${marker} and more\n`, marker), false);

  const repo = createRepo();
  repo.put(ANCHORS, repo.model.files[ANCHORS].replace('<a id="no-vendor"></a>\n', '```\n<a id="no-vendor"></a>\n```\n'));
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, 'has no line <a id="no-vendor"></a>']);
});

test('a guardrail that the tool runs sits in the layer gate; only kind engine has an exclude', () => {
  assert.deepEqual(guardrailProblems(/** @type {any} */ ({ ...engineGuardrail(), layer: 'human' })), [`guardrail ${ENGINE_ID} is of kind engine, which the tool runs, so its layer is gate (not human)`]);
  assertLine(parse((m) => { /** @type {any} */ (m.guardrails[0]).layer = 'review'; }).diagnostics, [BUILTIN_ID, 'so its layer is gate']);
  assertLine(parse((m) => { /** @type {any} */ (m.guardrails[0]).exclude = ['src/x/**']; }).diagnostics, [BUILTIN_ID, 'has an exclude, which only kind engine knows']);
  assertLine(parse((m) => { /** @type {any} */ (m.guardrails[2]).exclude = ['src/x/**']; }).diagnostics, [EXTERNAL_ID, 'has an exclude, which only kind engine knows']);
  assert.deepEqual(parse((m) => { engineOf(m).exclude = ['src/x/**']; }).diagnostics, []);
});

test('the enforcement file, engine configs and the vendored path name files of the tree; null passes', async () => {
  const repo = createRepo((m) => {
    m.policy.enforcement_file = 'AGENTS.md';
    m.policy.engines = { eslint: { config: 'eslint.config.mjs' }, ruff: { command: ['ruff'] } };
    m.policy.vendored_path = 'tools/square2';
  });
  const lines = (await load(repo.root)).diagnostics;
  assertLine(lines, ['[S2-MODEL] .square2/policy.json policy enforcement_file "AGENTS.md" matches no file']);
  assertLine(lines, ['[S2-MODEL] .square2/policy.json policy engines/eslint config "eslint.config.mjs" matches no file']);
  assertLine(lines, ['[S2-MODEL] .square2/policy.json policy vendored_path "tools/square2" matches no file']);
  repo.put('AGENTS.md', '# agents\n');
  repo.put('eslint.config.mjs', 'export default [];\n');
  repo.put('tools/square2/bin/square2.mjs', '\n');
  assert.deepEqual((await load(repo.root)).diagnostics, []);
  const nulls = createRepo((m) => { m.policy.enforcement_file = null; m.policy.vendored_path = null; });
  assert.deepEqual((await load(nulls.root)).diagnostics, []);
});

test('the order inside check.options and an edge extension is free data', async () => {
  const options = { rules: [{ id: 'b' }, { id: 'a' }] };
  const text = formatModelFile({ check: { engine: 'command', options }, edges: { observe: [{ id: 'z', extension: { list: [{ id: 'y' }, { id: 'x' }] } }] } });
  assert.ok(text.indexOf('"b"') < text.indexOf('"a"'));
  assert.ok(text.indexOf('"y"') < text.indexOf('"x"'));
  const repo = createRepo((m) => {
    withArchitecture(m);
    engineOf(m).check = { engine: 'command', options };
    /** @type {any} */ (m.architecture).edges.observe = [{ id: 'z', why: 'x', decided_by: `${ANCHORS}#layout`, extension: { list: [{ id: 'y' }, { id: 'x' }] } }];
  });
  const model = await load(repo.root);
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(/** @type {any} */ (model.guardrails.find((g) => g.id === ENGINE_ID)?.check)?.options, options);
});

test('review: triage_patterns and price', () => {
  const review = (/** @type {Record<string, unknown>} */ extra) => parse((m) => { m.review = { schema_version: 2, ...extra }; }).diagnostics;
  assert.deepEqual(review({ triage_patterns: ['migration', 'auth token'], price: { input: 3, cached: 0.3, output: 15, currency: 'USD' } }), []);
  assert.deepEqual(review({ price: { input: 0, cached: 0, output: 0 } }), []);
  assertLine(review({ price: { input: -1, cached: 0, output: 1 } }), ['.square2/review.json /price/input must be >= 0']);
  assertLine(review({ price: { input: 1, cached: 0 } }), ['.square2/review.json /price lacks required property "output"']);
  assertLine(review({ price: { input: 1, cached: 0, output: 1, tax: 2 } }), ['/price/tax is not an allowed property']);
  assertLine(review({ triage_patterns: ['a', 'a'] }), ['/triage_patterns/1 duplicates an earlier item']);
  assertLine(review({ triage_patterns: ['two\nlines'] }), ['/triage_patterns/0 must match']);
  const schema = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  assert.equal(schema.$defs.review.properties.triage_patterns['x-policy'], 'description');
  assert.equal(schema.$defs.review.properties.price['x-policy'], 'description');
});

test('the schema says why state, proof and require_reason carry no mark', () => {
  const g = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8')).$defs.guardrail.properties;
  assert.match(g.state.description, /lower rank needs an approval; a change to a higher rank is free/);
  assert.match(g.proof.description, /first proof is free; a changed or removed proof needs an approval/);
  assert.match(g.require_reason.description, /Any change needs an approval/);
  for (const key of ['state', 'proof', 'require_reason']) assert.equal(g[key]['x-policy'], undefined, key);
});

test('a guardrails file whose list is no list of records is [S2-MODEL]', () => {
  const texts = textsOf(baseModel());
  assertLine(readModelTexts({ ...texts, guardrails: formatModelFile({ schema_version: 2, guardrails: {} }) }, { today: TODAY }).diagnostics, ['.square2/guardrails.json /guardrails must be array']);
  assertLine(readModelTexts({ ...texts, guardrails: formatModelFile({ schema_version: 2, guardrails: ['just-a-string'] }) }, { today: TODAY }).diagnostics, ['.square2/guardrails.json /guardrails/0 must be object']);
  assertLine(parse((m) => { engineOf(m).instead = '   '; }).diagnostics, [ENGINE_ID, 'has an instead that is not one non-empty line']);
});

test('a failure proof needs a hex commit and a plain path', () => {
  for (const proof of [
    { kind: 'failure', commit: 'HEAD', replay: REPLAY },
    { kind: 'failure', commit: 'abc', replay: REPLAY },
    { kind: 'failure', commit: 'abcdef12', replay: '../x.json' },
    { kind: 'failure', commit: 'abcdef12', replay: '.square2/replay/*.json' },
  ]) {
    const res = parse((m) => { engineOf(m).proof = proof; });
    assert.ok(res.diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/guardrails.json ') && d.includes('/proof must match any of')), `${JSON.stringify(proof)}:\n${res.diagnostics.join('\n')}`);
  }
});

test('a merge commit as the proof commit: the report names its first parent', async () => {
  const repo = createRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  repo.git(['checkout', '-q', '-b', 'side']);
  repo.put('side.txt', 'x\n');
  const side = repo.commit('side');
  repo.git(['checkout', '-q', 'main']);
  repo.put('main.txt', 'y\n');
  const first = repo.commit('main');
  repo.git(['merge', '-q', '--no-ff', '-m', 'merge', 'side']);
  const merge = repo.git(['rev-parse', 'HEAD']);
  assert.notEqual(base, merge);
  const write = (/** @type {string} */ parent) => {
    repo.put(REPLAY, canonical({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: merge, fires: true }, parent: { sha: parent, fires: false } }));
    setProof(repo, { kind: 'failure', commit: merge, replay: REPLAY });
  };
  write(first);
  assert.deepEqual((await load(repo.root)).diagnostics, []);
  write(side);
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, 'names another parent than']);
});

test('an abbreviated commit id that two commits of the history share does not resolve', async () => {
  const repo = createRepo();
  const format = repo.git(['rev-parse', '--show-object-format']);
  const tree = repo.git(['rev-parse', 'HEAD^{tree}']);
  const parent = repo.git(['rev-parse', 'HEAD']);
  const body = (/** @type {number} */ n) => `tree ${tree}\nparent ${parent}\nauthor f <f@example.invalid> 0 +0000\ncommitter f <f@example.invalid> 0 +0000\n\nprobe ${n}\n`;
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {[number, number] | null} */
  let pair = null;
  for (let n = 0; pair === null; n++) {
    const text = body(n);
    const sha = createHash(format === 'sha256' ? 'sha256' : 'sha1').update(`commit ${Buffer.byteLength(text)}\0${text}`).digest('hex');
    const prefix = sha.slice(0, 7);
    const other = seen.get(prefix);
    if (other !== undefined) pair = [other, n];
    else seen.set(prefix, n);
  }
  const write = (/** @type {number} */ n) => {
    const r = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo.root, input: body(n), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const a = write(pair[0]);
  const b = write(pair[1]);
  assert.equal(a.slice(0, 7), b.slice(0, 7));
  const merged = git(repo.root, ['commit-tree', tree, '-p', a, '-p', b, '-m', 'merge']);
  repo.git(['update-ref', 'refs/heads/main', merged]);
  repo.put(REPLAY, canonical({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: a, fires: true }, parent: { sha: parent, fires: false } }));
  setProof(repo, { kind: 'failure', commit: a.slice(0, 7), replay: REPLAY });
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, `commit ${a.slice(0, 7)} does not resolve in the history of HEAD`]);
  setProof(repo, { kind: 'failure', commit: a, replay: REPLAY });
  assert.deepEqual((await load(repo.root)).diagnostics, []);
});

test('a replay report that the index holds as a file and the work tree as a link is refused', async () => {
  const { repo } = failureRepo();
  const outside = join(tempDir('square2-outside-'), 'report.json');
  writeFileSync(outside, readFileSync(join(repo.root, REPLAY)));
  rmSync(join(repo.root, REPLAY));
  symlinkSync(outside, join(repo.root, REPLAY));
  assertLine((await load(repo.root)).diagnostics, [ENGINE_ID, `replay names ${REPLAY}, which is no regular file in the work tree`]);
});

test('nothing in the model layer throws for odd content', async () => {
  const texts = textsOf(baseModel());
  for (const odd of ['', ' ', 'null', '[]', '"x"', '{"__proto__": {"a": 1}}\n', '{"constructor": 1}\n', '\ufeff{}\n', '{"a": 1e999}', '{"a": "\\ud800"}\n']) {
    for (const key of Object.keys(MODEL_FILES)) {
      const res = readModelTexts({ ...texts, [key]: odd }, { today: TODAY });
      assert.ok(Array.isArray(res.diagnostics));
    }
  }
});
