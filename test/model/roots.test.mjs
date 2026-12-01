import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { valueDepth } from '../../src/model/evidence.mjs';
import { MODEL_FILES, formatModelFile, loadModel, loadModelAt, modelDigest, readModelTexts } from '../../src/model/load.mjs';
import { hasMarkerLine } from '../../src/model/proof.mjs';
import { ANCHORS, ENGINE_ID, TODAY, baseArchitecture, baseModel, cleanup, createRepo, modelTexts, tempDir, withArchitecture } from '../support/model-fixture.mjs';

after(cleanup);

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

/**
 * @param {string[]} lines
 * @param {string} needle
 */
function assertLine(lines, needle) {
  assert.ok(lines.some((l) => l.includes(needle)), `${needle} not in\n${lines.join('\n')}`);
}

const NOT_TOP = '[S2-MODEL] . is not the top level of its git work tree';

test('a root below the top level of its work tree is read as outside git, with one line', async () => {
  const repo = createRepo();
  cpSync(join(repo.root, '.square2'), join(repo.root, 'sub/.square2'), { recursive: true });
  cpSync(join(repo.root, 'docs'), join(repo.root, 'sub/docs'), { recursive: true });
  repo.git(['add', '-A']);
  repo.commit('sub');
  const tracked = await load(join(repo.root, 'sub'));
  assert.equal(tracked.diagnostics.length, 1, tracked.diagnostics.join('\n'));
  assert.ok(tracked.diagnostics[0]?.startsWith(NOT_TOP));

  cpSync(join(repo.root, '.square2'), join(repo.root, 'loose/.square2'), { recursive: true });
  writeFileSync(join(repo.root, 'loose/x.md'), '<a id="no-vendor"></a>\n');
  const untracked = await load(join(repo.root, 'loose'));
  assert.equal(untracked.diagnostics.length, 1, untracked.diagnostics.join('\n'));
  assert.ok(untracked.diagnostics[0]?.startsWith(NOT_TOP));

  const link = join(tempDir('square2-link-'), 'top');
  symlinkSync(repo.root, link);
  assert.deepEqual((await load(link)).diagnostics, []);
});

test('at a revision, .square2 that is a link, a file or a submodule is present and not a directory', async () => {
  /** @param {(repo: ReturnType<typeof createRepo>) => void} make */
  const check = async (make) => {
    const repo = createRepo();
    repo.git(['rm', '-q', '-r', '--cached', '--', '.square2']);
    renameSync(join(repo.root, '.square2'), join(repo.root, 'model-copy'));
    make(repo);
    repo.commit('replace .square2');
    const at = await loadModelAt(repo.root, 'HEAD', { today: TODAY });
    assert.equal(at.present, true);
    assert.deepEqual(at.model?.diagnostics, ['[S2-MODEL] .square2 is not a directory — Instead: make .square2 a directory that holds the model files']);
  };
  await check((repo) => {
    symlinkSync('model-copy', join(repo.root, '.square2'));
    repo.git(['add', '--', '.square2']);
  });
  await check((repo) => repo.put('.square2', '{}\n'));
  await check((repo) => {
    repo.git(['update-index', '--add', '--cacheinfo', `160000,${repo.git(['rev-parse', 'HEAD'])},.square2`]);
  });
});

test('a prospective glob of generated_marker is compiled and must be a selector, in every loader', async () => {
  for (const [prospective, needle] of [
    [['nonexistent/**'], 'generated_marker prospective "nonexistent/**" is no glob of the patterns files or names'],
    [['src/[z-a].ts'], 'generated_marker prospective glob "src/[z-a].ts" is malformed'],
  ]) {
    const edit = (/** @type {import('../support/model-fixture.mjs').ModelSpec} */ m) => {
      withArchitecture(m);
      /** @type {any} */ (m.architecture).generated_marker.prospective = prospective;
    };
    assertLine(parse(edit).diagnostics, `[S2-MODEL] .square2/architecture.json ${needle}`);
    const repo = createRepo(edit);
    assertLine((await load(repo.root)).diagnostics, `[S2-MODEL] .square2/architecture.json ${needle}`);
    assertLine((await loadModelAt(repo.root, 'HEAD', { today: TODAY })).model?.diagnostics ?? [], `[S2-MODEL] .square2/architecture.json ${needle}`);
  }
});

test('fences: at most three spaces before a fence; a marker counts only at the first column outside a fence', () => {
  const marker = '<a id="x"></a>';
  /** @type {Array<[string, boolean]>} */
  const cases = [
    [`\`\`\`\n    \`\`\`\n${marker}\n\`\`\`\n`, false],
    [`\`\`\`\n> \`\`\`\n${marker}\n\`\`\`\n`, false],
    [`\`\`\`\n- \`\`\`\n${marker}\n\`\`\`\n`, false],
    [`~~~\n1. ~~~\n${marker}\n~~~\n`, false],
    [`- \`\`\`md\n  ${marker}\n  \`\`\`\n`, false],
    [`> ${marker}\n`, false],
    [` ${marker}\n`, false],
    [`   ${marker}\n`, false],
    [`\`\`\`foo\`\`\` is inline code\n\n${marker}\n`, true],
    [`\`\`\`\ncode\n\`\`\`\n${marker}\n`, true],
    [`   \`\`\`\ncode\n   \`\`\`\n${marker}\n`, true],
    [`\`\`\`\ncode\n${marker}\n`, false],
    [`~~~\n\`\`\`\n${marker}\n`, false],
    [`~~~~\n~~~\n${marker}\n~~~~\n`, false],
    [`\`\`\`md\n${marker}\n\`\`\`\n`, false],
    [`\`\`\`\r\ncode\r\n\`\`\`\r\n${marker}\r\n`, true],
    [`\`\`\`\r\n${marker}\r\n\`\`\`\r\n`, false],
    [`${marker}  \n`, true],
  ];
  for (const [text, expected] of cases) assert.equal(hasMarkerLine(text, marker), expected, JSON.stringify(text));
});

test('a converted file is checked for canonical form on its LF text: records out of order give both lines', async () => {
  const repo = createRepo();
  const reversed = [...repo.model.guardrails].reverse();
  repo.put('.square2/guardrails.json', `${JSON.stringify({ schema_version: 2, guardrails: reversed }, null, 2)}\n`);
  repo.commit('out of order');
  rmSync(join(repo.root, '.square2/guardrails.json'));
  repo.git(['-c', 'core.autocrlf=true', 'checkout', '--', '.square2/guardrails.json']);
  assert.ok(readFileSync(join(repo.root, '.square2/guardrails.json'), 'utf8').includes('\r\n'));
  const lines = (await load(repo.root)).diagnostics;
  assertLine(lines, '[S2-EOL] .square2/guardrails.json ');
  assertLine(lines, '[S2-MODEL] .square2/guardrails.json is not in canonical form');
});

test('an entry that is no regular file is "is not a regular file" in both loaders', async () => {
  const repo = createRepo();
  repo.put('.square2/review.json/x.json', '{}\n');
  assertLine((await load(repo.root)).diagnostics, '[S2-MODEL] .square2/review.json is not a regular file');
  repo.commit('dir');
  assertLine((await loadModelAt(repo.root, 'HEAD', { today: TODAY })).model?.diagnostics ?? [], '[S2-MODEL] .square2/review.json is not a regular file');
});

test('patterns refuse C1 controls, line separators, empty glob segments and a trailing slash', () => {
  /** @type {Array<[string, string, (m: import('../support/model-fixture.mjs').ModelSpec) => void]>} */
  const cases = [];
  for (const bad of ['a//b', 'docs/', 'src/\u0085x', 'src/ x', 'src/ x', 'src/\u009fx']) {
    cases.push(['policy', '/protected/0', (m) => { m.policy.protected = [bad]; }]);
    cases.push(['guardrails', '/scope/0', (m) => { /** @type {any} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).scope = [bad]; }]);
  }
  for (const bad of ['src/\u0085x.ts', 'a b']) {
    cases.push(['policy', '/vendored_path', (m) => { m.policy.vendored_path = bad; }]);
    cases.push(['policy', '/watched/0', (m) => { m.policy.watched = [`${bad}#/x`]; }]);
    cases.push(['policy', '/watched/0', (m) => { m.policy.watched = [`a.json#/x${bad}`]; }]);
  }
  for (const id of ['x\u0001', 'x\u0085', 'x ']) {
    cases.push(['guardrails', '/proof', (m) => { /** @type {any} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).proof = { kind: 'decision', anchor: `${ANCHORS}#${id}` }; }]);
    cases.push(['guardrails', '/proof', (m) => { /** @type {any} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).proof = { kind: 'decision', anchor: `docs/a\u0085.md#${id}` }; }]);
  }
  for (const [key, pointer, edit] of cases) {
    const res = parse(edit);
    const file = MODEL_FILES[/** @type {keyof typeof MODEL_FILES} */ (key)];
    assert.ok(res.diagnostics.some((d) => d.startsWith(`[S2-MODEL] ${file} `) && d.includes(pointer)), `${pointer}:\n${res.diagnostics.join('\n')}`);
  }
  const exception = { id: 'E-1', guardrail: ENGINE_ID, reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-12-01' };
  for (const scope of ['src/\u0085x', 'src/ x', 'src/ x']) {
    const res = parse((m) => { m.exceptions = { schema_version: 2, exceptions: [{ ...exception, scope }] }; });
    assert.ok(res.diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/exceptions.json ') && d.includes('/scope must match')), res.diagnostics.join('\n'));
  }
  const ok = parse((m) => { m.review = { schema_version: 2, triage_patterns: ['one line', 'é 漢'] }; });
  assert.deepEqual(ok.diagnostics, []);
  for (const bad of ['two\nlines', '   ', 'a b']) {
    const res = parse((m) => { m.review = { schema_version: 2, triage_patterns: [bad] }; });
    assert.ok(res.diagnostics.some((d) => d.includes('/triage_patterns/0 must match')), JSON.stringify(bad));
  }
});

/**
 * @param {unknown} node
 * @param {string[]} out
 * @returns {string[]} every pattern of a schema
 */
function patternsOf(node, out = []) {
  if (Array.isArray(node)) for (const n of node) patternsOf(n, out);
  else if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'pattern' && typeof v === 'string') out.push(v);
      else patternsOf(v, out);
    }
  }
  return out;
}

test('every pattern of the four schemas answers a 200,000-character hostile string within one second', () => {
  const n = 200000;
  const hostile = [
    `${'a'.repeat(n)}\n`, `${' '.repeat(n)}\n`, `${'a/'.repeat(n / 2)} `, '/'.repeat(n), `${'./'.repeat(n / 2)}\u0001`,
    `${'a.'.repeat(n / 2)}#`, 'a-'.repeat(n / 2), `${'a'.repeat(n)}# `, `${'0'.repeat(n)}g`, `${'a b'.repeat(n / 3)} `,
    `${'a#'.repeat(n / 2)}\u0085`, `${'../'.repeat(n / 3)}x`, `${'\t'.repeat(n)}x\t`, `${'a'.repeat(n)}/`,
  ];
  const patterns = new Set();
  for (const name of ['model', 'baseline', 'exceptions', 'approvals']) {
    patternsOf(JSON.parse(readFileSync(new URL(`../../schemas/${name}.v2.json`, import.meta.url), 'utf8')), /** @type {string[]} */ ([])).forEach((p) => patterns.add(p));
  }
  assert.ok(patterns.size > 10);
  for (const pattern of patterns) {
    const re = new RegExp(pattern, 'u');
    for (const s of hostile) {
      const start = performance.now();
      re.test(s);
      const ms = performance.now() - start;
      assert.ok(ms < 1000, `${pattern} took ${Math.round(ms)} ms on ${JSON.stringify(s.slice(0, 12))}…`);
    }
  }
});

test('the digest ignores $schema in the policy and in the architecture', () => {
  const plain = parse((m) => withArchitecture(m));
  const marked = parse((m) => {
    withArchitecture(m);
    m.policy = { $schema: '../schemas/model.v2.json', ...m.policy };
    m.architecture = { $schema: 'https://example.invalid/model.v2.json', .../** @type {Record<string, unknown>} */ (m.architecture) };
  });
  assert.deepEqual(plain.diagnostics, []);
  assert.deepEqual(marked.diagnostics, []);
  assert.equal(modelDigest(marked), modelDigest(plain));
  const other = parse((m) => {
    withArchitecture(m);
    m.policy = { $schema: 'other.json', ...m.policy };
    m.architecture = { $schema: 'other.json', .../** @type {Record<string, unknown>} */ (m.architecture) };
  });
  assert.equal(modelDigest(other), modelDigest(plain));
  assert.notEqual(modelDigest({ ...plain, architecture: baseArchitecture().architecture }), modelDigest({ ...plain, architecture: { ...baseArchitecture().architecture, layers: [] } }));
});

test('a root where git cannot read the revision is [S2-HISTORY]', async () => {
  const none = join(tempDir('square2-none-'), 'no-such-directory');
  const plain = tempDir('square2-plain-');
  mkdirSync(join(plain, 'sub'));
  for (const root of [none, plain]) {
    await assert.rejects(loadModelAt(root, 'HEAD'), (err) => err instanceof ToolError && err.code === 'S2-HISTORY', root);
  }
  assert.ok(Array.isArray((await load(none)).diagnostics));
});

test('formatModelFile refuses a value that holds itself or that JSON cannot hold', () => {
  /** @type {Record<string, unknown>} */
  const o = {};
  o.o = o;
  const start = performance.now();
  assert.throws(() => formatModelFile(o), /64 levels or holds itself/);
  assert.ok(performance.now() - start < 1000);
  assert.ok(valueDepth(o) > 64);
  assert.throws(() => formatModelFile(undefined), /JSON cannot hold/);
  assert.throws(() => formatModelFile({ a: Infinity }), /JSON cannot hold/);
  assert.throws(() => formatModelFile([1, () => 1]), /JSON cannot hold/);
  assert.throws(() => formatModelFile({ a: 1n }), /JSON cannot hold/);
  /** @type {unknown[]} */
  const shared = [];
  let wide = /** @type {unknown} */ (shared);
  for (let i = 0; i < 40; i++) wide = [wide, wide];
  assert.equal(valueDepth(wide), 41);
  assert.equal(formatModelFile({ a: [1, 2], b: undefined }), '{\n  "a": [\n    1,\n    2\n  ]\n}\n');
});

test('a git command that fails is one line and loadModel does not throw', async () => {
  const plain = createRepo();
  writeFileSync(join(plain.root, '.git/index'), 'garbage');
  const lines = (await load(plain.root)).diagnostics;
  assert.equal(lines.filter((l) => l.startsWith('[S2-MODEL] . cannot be read by git (')).length, 1, lines.join('\n'));

  const proof = createRepo();
  const c1 = proof.git(['rev-parse', 'HEAD']);
  proof.put('src/bad.ts', "import x from 'vendor';\n");
  const c2 = proof.commit('violation');
  const replay = `.square2/replay/${ENGINE_ID}.json`;
  proof.put(replay, `${JSON.stringify({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c2, fires: true }, parent: { sha: c1, fires: false } }, null, 2)}\n`);
  proof.write('guardrails', { schema_version: 2, guardrails: proof.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof: { kind: 'failure', commit: c2, replay } } : g)) });
  proof.commit('proof');
  assert.deepEqual((await load(proof.root)).diagnostics, []);
  writeFileSync(join(proof.root, '.git/index'), 'garbage');
  const broken = (await load(proof.root)).diagnostics;
  assert.ok(broken.some((l) => l.startsWith('[S2-MODEL] . cannot be read by git (')), broken.join('\n'));
});

test('.square2 that is a link or a file is one line, and nothing behind the link is read', async () => {
  const target = tempDir('square2-target-');
  writeFileSync(join(target, 'policy.json'), '{ "schema_version": 9, "colour": "red" }\n');
  writeFileSync(join(target, 'guardrails.json'), '{ "nope": true }\n');
  const only = '[S2-MODEL] .square2 is not a directory — Instead: make .square2 a directory that holds the model files';
  /** @param {string} dir */
  const asLink = (dir) => symlinkSync(target, join(dir, '.square2'));
  /** @param {string} dir */
  const asFile = (dir) => writeFileSync(join(dir, '.square2'), '{ "schema_version": 9 }\n');
  for (const make of [asLink, asFile]) {
    const top = createRepo();
    top.git(['rm', '-q', '-r', '--cached', '--', '.square2']);
    rmSync(join(top.root, '.square2'), { recursive: true });
    make(top.root);
    assert.deepEqual((await load(top.root)).diagnostics, [only]);
    mkdirSync(join(top.root, 'sub'));
    make(join(top.root, 'sub'));
    assert.deepEqual((await load(join(top.root, 'sub'))).diagnostics, [only]);
    const outside = tempDir('square2-outside-');
    make(outside);
    assert.deepEqual((await load(outside)).diagnostics, [only]);
  }
});

test('a revision that is no text is [S2-HISTORY]', async () => {
  const repo = createRepo();
  for (const rev of [undefined, null, 42, {}]) {
    await assert.rejects(loadModelAt(repo.root, /** @type {any} */ (rev)), (err) => err instanceof ToolError && err.code === 'S2-HISTORY', String(rev));
  }
});

test('formatModelFile refuses functions, symbols and objects that are no plain object or array, with the reason', () => {
  assert.throws(() => formatModelFile({ a: () => 1 }), /JSON cannot hold the value: it holds a function/);
  assert.throws(() => formatModelFile({ d: new Date(0) }), /neither a plain object nor an array \(Date\)/);
  assert.throws(() => formatModelFile({ m: new Map([['a', 1]]) }), /neither a plain object nor an array \(Map\)/);
  assert.throws(() => formatModelFile({ s: Symbol('s') }), /it holds a symbol/);
  assert.throws(() => formatModelFile({ [Symbol('k')]: 1 }), /it holds a symbol/);
  class Thing { constructor() { this.a = 1; } }
  assert.throws(() => formatModelFile({ t: new Thing() }), /\(Thing\)/);
  assert.equal(formatModelFile({ a: { b: [1, { c: null }], u: undefined }, n: Object.create(null) }), '{\n  "a": {\n    "b": [\n      1,\n      {\n        "c": null\n      }\n    ]\n  },\n  "n": {}\n}\n');
});

test('no schema file holds a character above U+007E or a control character; the exception scope says the rule in force', () => {
  const dir = new URL('../../schemas/', import.meta.url);
  const names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  assert.ok(names.length >= 4);
  for (const name of names) {
    const text = readFileSync(new URL(name, dir), 'utf8');
    const bad = [...text].filter((c) => (c.codePointAt(0) ?? 0) > 0x7e || ((c.codePointAt(0) ?? 0) < 0x20 && c !== '\n'));
    assert.deepEqual(bad.map((c) => c.codePointAt(0)?.toString(16)), [], name);
  }
  const scope = JSON.parse(readFileSync(new URL('exceptions.v2.json', dir), 'utf8')).properties.exceptions.items.properties.scope;
  assert.doesNotMatch(scope.description, /probe/);
  assert.match(scope.description, /some alternative of it holds no literal character other than '\/' and '\.'/);
});

test('a git command that fails: the line holds a fixed text with the exit code; what git printed goes to the notice of loadModel', async () => {
  const plain = createRepo();
  writeFileSync(join(plain.root, '.git/index'), 'garbage');
  /** @type {string[]} */
  const notices = [];
  const model = await loadModel(plain.root, { today: TODAY, notice: (l) => { notices.push(l); } });
  const lines = model.diagnostics.filter((l) => l.startsWith('[S2-MODEL] . cannot be read by git ('));
  assert.equal(lines.length, 1, model.diagnostics.join('\n'));
  assert.match(lines[0] ?? '', /^\[S2-MODEL\] \. cannot be read by git \(git [a-z-]+ exited 128\) — Instead: repair the repository until git status works, then run again$/);
  assert.ok(!(lines[0] ?? '').includes('index'), lines[0]);
  assert.ok(notices.length > 0 && notices.every((l) => l.startsWith('git (reading the model): ')), notices.join('\n'));
  assert.ok(notices.some((l) => l.includes('index')), notices.join('\n'));
  assert.ok(!notices.some((l) => l.includes(plain.root)), notices.join('\n'));
});
