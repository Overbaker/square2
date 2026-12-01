// square² is its own first consumer: its check, its self-test and its judge run on a copy of this
// repository as it is, and its CI runs the judge of the base's copy.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { matchAny } from '../../src/api.mjs';
import { formatModelFile } from '../../src/model/load.mjs';
import { REPO, bin, shown } from '../support/cli-fixture.mjs';
import { runSteps } from '../support/cli-templates.mjs';
import { TODAY, cleanup, git, tempDir } from '../support/model-fixture.mjs';
import { selfRepo } from '../support/self-repo.mjs';
import { parseYaml } from '../support/workflow-yaml.mjs';

after(cleanup);

const read = (/** @type {string} */ p) => readFileSync(p, 'utf8');
/** @type {Array<{ id: string, kind: string, state: string, law: string, instead: string, scope: string[], proof: { kind: string, anchor: string }, check: { engine: string } }>} */
const MODEL = JSON.parse(read(join(REPO, '.square2', 'guardrails.json'))).guardrails;
const LAYERS_ANCHOR = 'docs/decisions.md#layers-and-imports';
const ci = parseYaml(read(join(REPO, '.github', 'workflows', 'ci.yml')));
const steps = (/** @type {any} */ job) => /** @type {any[]} */ (job.steps ?? []);

/** @typedef {Array<[string, (text: string) => string]>} Changes */

/**
 * The change that puts lines on top of a file.
 * @param {string} path
 * @param {string} lines
 * @returns {[string, (text: string) => string]}
 */
const top = (path, lines) => [path, (t) => `${lines}\n${t}`];

/**
 * A list of names in braces between spaces, of exactly `length` characters: the text between a
 * keyword and `from` at the upper limit of a bound.
 * @param {number} length
 * @param {string} prefix
 * @returns {string}
 */
function namesOf(length, prefix) {
  let names = '';
  for (let i = 0; ` { ${names} } `.length < length - 6; i++) names += `${names ? ', ' : ''}${prefix}${i}`;
  const text = ` { ${names} } `;
  return `${text.slice(0, 3)}${'x'.repeat(length - text.length)}${text.slice(3)}`;
}

/** A text of `length` characters without a space, a quote or a #. */
const pad = (/** @type {number} */ length) => 'p'.repeat(length);

/**
 * The forms of an import that the laws of the import guardrails name, each a line or lines with
 * the specifier `spec`, with a line break wherever the pattern allows one.
 * @type {Array<(spec: string) => string>}
 */
const IMPORT_FORMS = [
  (spec) => `import${namesOf(290, 'q')}from '${spec}';`,
  (spec) => `import { a } from '${spec}';`,
  (spec) => `export * from "${spec}";`,
  (spec) => `export {\n  b,\n} from\n  '${spec}';`,
  (spec) => `  import '${spec}';`,
  (spec) => `import "${spec}";`,
  (spec) => `const c = await import(\n  \`${spec}\`\n);`,
  (spec) => `const d = await import('${spec}');`,
  (spec) => `const e = await import\n  ("${spec}");`,
  (spec) => `/** @type {import("${spec}").X} */\nlet f;`,
  (spec) => `/**\n * @param {Array<import('${spec}').X>} g\n */\nlet g1;`,
  (spec) => `// @type {A | import("${spec}").X}\nlet h1;`,
];

/**
 * Every form that the law of a layer guardrail names, with a specifier from `path` into each of
 * its forbidden `layers` at least once: plain, through a directory `inside` and back out with /../,
 * with a doubled slash, through src/, by new URL, and into api.mjs when `api`. `up` leads from the
 * file to src/. The first change also holds a legal schema URL.
 * @param {string} path
 * @param {string} up
 * @param {string[]} layers
 * @param {string} inside
 * @param {boolean} api
 * @returns {Changes}
 */
function layerForms(path, up, layers, inside, api) {
  const at = (/** @type {number} */ i, /** @type {string} */ file) => (layers.length === 0 ? 'api.mjs' : `${layers[i % layers.length]}/${file}`);
  /** @type {string[]} */
  const lines = IMPORT_FORMS.map((form, i) => form(`${up}${at(i, `x${i}.mjs`)}`));
  lines.push(
    `const g = await import(\n  new\n  URL(\n  '${up}${at(1, 'y.mjs')}', import.meta.url));`,
    `import { h } from '${up}${inside}/../${at(2, 'y.mjs')}';`,
    `import { i } from './/${up}${at(3, 'y.mjs')}';`,
    `import { j } from '${up}../src/${at(4, 'y.mjs')}';`,
    `import { n } from '${up}${inside}/..//${at(5, 'y.mjs')}';`,
    `import { o } from '${up}${inside}/../../src/${at(6, 'y.mjs')}';`,
    `const pd = '${pad(360)}'; const q = await import('${up}${at(7, 'y.mjs')}');`,
    `/** @type {         import('${up}${at(8, 'y.mjs')}').X} */\nlet r;`,
  );
  if (api) lines.push(`import { k } from '${up}api.mjs';`, `const l = await import('${up}../src/api.mjs');`);
  for (const layer of layers.slice(IMPORT_FORMS.length)) lines.push(`import { m } from '${up}${layer}/z.mjs';`);
  lines[0] = `${lines[0]}\nconst schema = new URL('${up}../schemas/model.v2.json', import.meta.url);`;
  return lines.map((l) => top(path, l));
}

/**
 * Every form of an import that the laws of S2-ONE-RUNNER and S2-ZERO-DEPS-IMPORTS name, each once.
 * @param {string} path
 * @param {string} spec
 * @returns {Changes}
 */
const importForms = (path, spec) => [
  ...IMPORT_FORMS.map((form) => top(path, form(spec))),
  top(path, `const pd = '${pad(360)}'; const q = await import('${spec}');`),
  top(path, `/** @type {         import('${spec}').X} */\nlet r;`),
];

const JUDGE_TEMPLATE = 'templates/consumer/.github/workflows/square2-judge.yml';
const INIT = 'git init --quiet square2-objects\n';
/** @param {string} line @returns {[string, (text: string) => string]} */
const judgeLine = (line) => [JUDGE_TEMPLATE, (t) => t.replace(INIT, `${INIT}          ${line}\n`)];

/**
 * The forbidden layers of each layer guardrail, by the table of docs/decisions.md.
 * @type {Record<string, string[]>}
 */
const FORBIDDEN = {
  base: ['cli', 'review', 'issues', 'learn', 'kernel', 'checks', 'judge', 'model'],
  checks: ['cli', 'review', 'issues', 'learn', 'kernel', 'judge'],
  judge: ['cli', 'review', 'issues', 'learn', 'kernel', 'checks'],
  kernel: ['cli', 'review', 'issues', 'learn', 'judge'],
  learn: ['cli', 'review', 'issues', 'judge'],
  model: ['cli', 'review', 'issues', 'learn', 'kernel', 'checks', 'judge'],
  review: ['cli', 'judge'],
};

/**
 * For each guardrail of the model, small changes of real files of the repository that break its
 * law: each entry is a path and the change of its text, and each gives one finding. Together they
 * hold every form that the law names, so that a pattern without one of its alternatives fails.
 * @type {Record<string, Changes>}
 */
const BREAKS = {
  'S2-JUDGE-BASE-COPY': [
    [JUDGE_TEMPLATE, (t) => t.replace('git -C square2-objects cat-file -e "$HEAD^{commit}"', 'git -C square2-objects checkout --quiet "$HEAD"')],
    judgeLine('- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1'),
    judgeLine('gh pr checkout "$PR"'),
    judgeLine('git-checkout "$HEAD"'),
    judgeLine('git checkout --quiet "$HEAD"'),
    judgeLine('git --no-pager show "$HEAD:package.json" > package.json'),
    judgeLine('git -c core.quotepath=off -C square2-objects \\\n            switch --detach "$HEAD"'),
    judgeLine('git -C square2-objects --no-pager restore --source "$HEAD" .'),
    judgeLine('git --no-pager -C square2-objects rebase "$HEAD"'),
    judgeLine('git \\\n            worktree add ../w "$HEAD"'),
    judgeLine('git -C \\\n            square2-objects --no-pager clone . ../w'),
    judgeLine('git -C square2-objects \\\n            --no-pager merge "$HEAD"'),
    judgeLine('git --no-pager \\\n            -C square2-objects pull . "$HEAD"'),
    judgeLine('git --no-pager -C \\\n            square2-objects cherry-pick "$HEAD"'),
    judgeLine('git -C square2-objects --no-pager \\\n            reset --hard "$HEAD"'),
    judgeLine('git -C square2-objects cat-file -p "$HEAD:package.json" > package.json'),
    judgeLine('git -C square2-objects archive --format=tar "$REF" | tar -x -C "$tool"'),
    judgeLine('git -C square2-objects archive --format=tar "$HEAD" | tar -x -C "$tool"'),
    judgeLine('git -C square2-objects fetch --quiet --no-tags "$SERVER_URL/$REPOSITORY" "$BASE" "$HEAD:refs/heads/x"'),
    judgeLine('git -C square2-objects fetch --quiet \\\n            origin "+$HEAD:refs/heads/y"'),
    judgeLine(`git -C square2-objects fetch --quiet ${pad(250)} "$HEAD:refs/heads/z"`),
    judgeLine('git -C square2-objects cat-file -e "$BASE" && git -C square2-objects archive --format=tar refs/heads/x | tar -x -C .'),
    judgeLine('git -C square2-objects archive --format=tar --prefix="$BASE" refs/heads/x | tar -x -C .'),
    judgeLine('git -C square2-objects archive --format=tar --prefix="$BASE"/ refs/heads/x | tar -x -C "$tool"'),
    judgeLine('git -C square2-objects archive --format=tar FETCH_HEAD | tar -x -C "$tool"'),
    judgeLine('git -C square2-objects ls-tree \\\n            FETCH_HEAD'),
    judgeLine(`git -C square2-objects ls-tree --abbrev=${pad(250)} FETCH_HEAD`),
    judgeLine('git -C square2-objects -c core.quotepath=off --no-pager checkout --quiet "$HEAD"'),
    judgeLine('/usr/bin/git checkout "$HEAD"'),
    judgeLine('/usr/bin/gh pr view'),
    judgeLine('git -C square2-objects fetch-pack "$URL"'),
    judgeLine('git init-db'),
    judgeLine('x="$(git -C square2-objects show "$HEAD:package.json")"'),
    judgeLine('true && git -C square2-objects log "$HEAD"'),
    judgeLine('true | git -C square2-objects grep x "$HEAD"'),
    judgeLine('true; git -C square2-objects diff "$HEAD"'),
    judgeLine('true &git -C square2-objects describe "$HEAD"'),
    judgeLine('GIT_DIR=square2-objects/.git git rev-list "$HEAD"'),
    judgeLine('- run: git -C square2-objects notes "$HEAD"'),
    judgeLine(`echo "${pad(370)}"; git -C square2-objects bisect "$HEAD"`),
    judgeLine(`/${pad(97)}/git -C square2-objects blame "$HEAD"`),
    judgeLine(`git -c x=${pad(272)} -C square2-objects tag t "$HEAD"`),
    judgeLine(`git -C \\\n${' '.repeat(36)}square2-objects branch b "$HEAD"`),
    judgeLine(`A=${pad(48)} git -C square2-objects gc`),
    judgeLine('true;         git -C square2-objects prune'),
    judgeLine('echo "$#"; git -C square2-objects fsck "$HEAD"'),
    ...['read-tree', 'am', 'apply', 'sparse-checkout', 'stash', 'checkout-index']
      .map((command) => judgeLine(`git -C square2-objects ${command} "$HEAD"`)),
  ],
  'S2-JUDGE-BASE-ENV': [
    [JUDGE_TEMPLATE, (t) => t.replace('BASE: ${{ github.event.pull_request.base.sha }}\n          VENDORED', 'BASE: ${{ github.event.pull_request.head.sha }}\n          VENDORED')],
    [JUDGE_TEMPLATE, (t) => t.replace('BASE: ${{ github.event.pull_request.base.sha }}\n        shell', 'BASE: ${{ github.event.pull_request.base.sha }} ${{ github.event.pull_request.head.sha }}\n        shell')],
    judgeLine('BASE="$HEAD"'),
    judgeLine(`echo "${pad(370)}"; BASE=x`),
    judgeLine('echo "$#"; BASE=y'),
  ],
  'S2-LAYER-BASE': layerForms('src/base/clock.mjs', '../', FORBIDDEN.base ?? [], 'base', true),
  'S2-LAYER-CHECKS': layerForms('src/checks/engines/pattern.mjs', '../../', FORBIDDEN.checks ?? [], 'model', true),
  'S2-LAYER-JUDGE': layerForms('src/judge/ratchet.mjs', '../', FORBIDDEN.judge ?? [], 'model', true),
  'S2-LAYER-KERNEL': layerForms('src/kernel/run.mjs', '../', FORBIDDEN.kernel ?? [], 'checks', true),
  'S2-LAYER-LEARN': layerForms('src/learn/replay.mjs', '../', FORBIDDEN.learn ?? [], 'kernel', true),
  'S2-LAYER-MODEL': [
    ['src/api.mjs', (t) => `${t}export const run = () => import('./kernel/run.mjs');\n`],
    ...layerForms('src/model/load.mjs', '../', FORBIDDEN.model ?? [], 'base', true),
  ],
  'S2-LAYER-REVIEW': [
    top('src/review/run.mjs', "import { main } from '../cli/main.mjs';"),
    ...layerForms('src/issues/publish.mjs', '../', FORBIDDEN.review ?? [], 'review', true),
  ],
  'S2-LAYER-CLI': layerForms('src/cli/main.mjs', '../', [], 'review', true),
  'S2-LOADERS': [
    top('src/base/secrets.mjs', 'const req = createRequire (import.meta.url);'),
    top('src/base/secrets.mjs', `const padding = '${pad(360)}'; const own = createRequire(import.meta.url);`),
    top('src/base/secrets.mjs', `import {${namesOf(290, 'r').slice(2, -2)}, createRequire } from 'node:module';`),
    top('src/base/secrets.mjs', `import { createRequire as cr,${namesOf(290, 's').slice(2, -2)}} from "node:module";`),
    top('src/base/secrets.mjs', "import { createRequire } from 'node:module';"),
    top('src/base/secrets.mjs', "const fs = process.getBuiltinModule('node:fs');"),
    top('src/base/secrets.mjs', "const natives = process.binding('fs');"),
    top('bin/square2.mjs', "process.dlopen({ exports: {} }, 'addon.node');"),
    top('src/base/secrets.mjs', "const linked = process._linkedBinding('x');"),
    top('src/kernel/plan.mjs', "const loaded = Module._load('x', null, false);"),
  ],
  'S2-ONE-GLOB': [
    top('src/kernel/plan.mjs', `const p5 = ':(attr:text eol=lf ${pad(80)},glob)src/**';`),
    top('src/kernel/plan.mjs', "env.GIT_GLOB_PATHSPECS = '1';"),
    top('src/kernel/plan.mjs', "env['GIT_GLOB_PATHSPECS'] = '1';"),
    top('src/kernel/plan.mjs', "const env2 = { 'GIT_GLOB_PATHSPECS': '1' };"),
    top('src/kernel/plan.mjs', 'const hit = path.matchesGlob(p, g);'),
    top('src/kernel/plan.mjs', `const padding = '${pad(360)}'; const hit2 = matchesGlob(p, g);`),
    top('src/kernel/plan.mjs', `import {${namesOf(290, 't').slice(2, -2)}, matchesGlob } from 'node:path';`),
    top('src/kernel/plan.mjs', `import { matchesGlob as mg,${namesOf(290, 'u').slice(2, -2)}} from "node:path";`),
    top('src/kernel/plan.mjs', `import {${namesOf(290, 'v').slice(2, -2)}, globSync } from 'node:fs';`),
    top('src/kernel/plan.mjs', `import { glob as gg,${namesOf(290, 'w').slice(2, -2)}} from "node:fs/promises";`),
    ['src/review/prepare.mjs', (t) => t.replace('`:(literal)${p}`', '`:(exclude,glob)${p}`')],
    top('src/kernel/plan.mjs', "const p1 = ':(glob)src/**';"),
    top('src/kernel/plan.mjs', "const p2 = ':(top,glob)src/**';"),
    top('src/kernel/plan.mjs', "const p3 = ':(attr:text,glob)src/**';"),
    top('src/kernel/plan.mjs', "const p4 = ':(glob,icase)src/**';"),
    top('src/kernel/plan.mjs', "const flag = '--glob-pathspecs';"),
    top('src/kernel/plan.mjs', "const env = { GIT_GLOB_PATHSPECS: '1' };"),
    top('src/kernel/plan.mjs', "import { matchesGlob } from 'node:path';"),
    top('src/kernel/plan.mjs', "import { globSync } from 'node:fs';"),
    top('src/kernel/plan.mjs', 'import {\n  readFileSync,\n  glob,\n} from "node:fs/promises";'),
    top('src/kernel/plan.mjs', "fs.glob('*.mjs', () => {});"),
    top('src/kernel/plan.mjs', "fsp.globSync\n  ('*.mjs');"),
    top('src/kernel/plan.mjs', "await promises.glob('*.mjs');"),
  ],
  'S2-ONE-RUNNER': importForms('src/base/git.mjs', 'node:child_process'),
  'S2-ZERO-DEPS-IMPORTS': importForms('src/base/glob.mjs', 'picomatch'),
  'S2-ZERO-DEPS-KEYS': ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']
    .map((key) => ['package.json', (t) => t.replace('{\n', `{\n  "${key}": {},\n`)]),
};

/**
 * Ordinary text that no guardrail of the model may flag, under src/ and bin/.
 */
const LEGAL = [
  "// never call import('picomatch')",
  "// forbid import('../model/load.mjs')",
  "/** Never call import('eslint') directly. */",
  " * Never call import('../cli/main.mjs'), import('../api.mjs') or import('pkg') here.",
  ...['//', '/*', ' *'].map((start) => `${start} never ${['cli', 'review', 'issues', 'learn', 'kernel', 'checks', 'judge', 'model']
    .map((layer) => `import('../${layer}/x.mjs')`).join(', ')}, import('../api.mjs'), import('node:child_process') or import('pkg')${start === '/*' ? ' */' : ''}`),
  '// The child resolves eslint from the checked repository; it needs no createRequire of its own.',
  '// git takes literal paths here, never --glob-pathspecs: the one matcher is src/base/glob.mjs.',
  "const m1 = 'it needs no createRequire, getBuiltinModule, process.binding, dlopen, _linkedBinding or Module._load of its own';",
  "const m2 = 'never :(glob), --glob-pathspecs, GIT_GLOB_PATHSPECS, matchesGlob, fs.glob, glob or globSync';",
  ' * createRequire(import.meta.url) and matchesGlob(p, g) and fs.glob(x) in a comment',
  "/* const own = createRequire(import.meta.url); env.GIT_GLOB_PATHSPECS = '1'; */",
  'throw new Error(\'cannot read the key from "package.json"\');',
  "// the value comes from 'policy.json' of the base",
  "/** Reads values from 'policy.json' at startup. */",
  "const re = /from '([^']+)'/;",
  "const s1 = `import x from 'pkg';`;",
  "const s2 = 'fetched from \"origin\"';",
  "const SAMPLE = \"import { x } from 'picomatch';\";",
  'const msg = (p) => `copied from "${p}"`;',
  '// copied from "policy.json"',
  '// the kernel runs the checks, and the judge reads the model from base without them',
  "const schema = new URL('../../schemas/model.v2.json', import.meta.url);",
  '// globRoots, matchGlob and globToRegExp are names; a glob such as src/** is a text about globs',
  "const roots = { globRoots: 1, matchGlob: 2, globToRegExp: 3 };",
];

/** A real file in each directory under src/ and bin/. */
const LEGAL_FILES = ['bin/square2.mjs', 'src/api.mjs', 'src/base/clock.mjs', 'src/checks/engines/pattern.mjs', 'src/cli/main.mjs', 'src/issues/publish.mjs',
  'src/judge/ratchet.mjs', 'src/kernel/plan.mjs', 'src/learn/replay.mjs', 'src/model/load.mjs', 'src/review/run.mjs'];

test('the model of the tool: every guardrail is a pattern guardrail in enforce with a decision of docs/decisions.md and both fixture trees', () => {
  const decisions = read(join(REPO, 'docs', 'decisions.md'));
  const policy = JSON.parse(read(join(REPO, '.square2', 'policy.json')));
  assert.equal(policy.branch, 'main');
  assert.equal(policy.vendored_path, null);
  assert.deepEqual(policy.approvers, ['maintainers']);
  assert.deepEqual(policy.anchors, ['docs/decisions.md']);
  assert.ok(policy.protected.includes('.github/workflows/**'), 'the workflows that run the checks are protected');
  assert.ok(MODEL.length > 0);
  for (const g of MODEL) {
    assert.match(g.id, /^S2-/);
    assert.deepEqual([g.kind, g.state, g.check.engine, g.proof.kind], ['engine', 'enforce', 'pattern', 'decision'], g.id);
    const [file, anchor] = g.proof.anchor.split('#');
    assert.equal(file, 'docs/decisions.md', g.id);
    assert.ok(decisions.split('\n').includes(`<a id="${anchor}"></a>`), `${g.id}: the anchor ${anchor}`);
    for (const kind of ['bad', 'good']) assert.ok(existsSync(join(REPO, '.square2', 'fixtures', g.id, kind)), `${g.id}: ${kind}`);
  }
  assert.ok(!existsSync(join(REPO, '.square2', 'architecture.json')), 'no architecture.json');
});

test('the tool checks its own repository: selftest and check pass, with no finding line and no diagnostic', () => {
  const r = selfRepo();
  const selftest = bin(['selftest'], { cwd: r.root });
  assert.equal(selftest.code, 0, shown(selftest));
  assert.match(selftest.stderr, new RegExp(`^square2: selftest ok \\(${MODEL.length} engine guardrails fired on their bad fixtures and not on their good ones\\)$`, 'm'));
  const check = bin(['check'], { cwd: r.root });
  assert.equal(check.code, 0, shown(check));
  assert.equal(check.stdout, '', 'no finding line and no diagnostic');
  assert.match(check.stderr, new RegExp(`^square2: ok \\(${MODEL.length} guardrails, 0 findings`, 'm'));
  assert.doesNotMatch(`${check.stdout}${check.stderr}`, /\[S2-/);
});

test('each law holds on the real code: a small change of a real file that breaks it gives a finding of its guardrail, exit 1', () => {
  assert.deepEqual(Object.keys(BREAKS).sort(), MODEL.map((g) => g.id).sort(), 'one change for every guardrail of the model');
  const r = selfRepo();
  for (const g of MODEL) {
    const changes = BREAKS[g.id] ?? [];
    for (const [path, change] of changes) r.edit(path, change);
    const res = bin(['check'], { cwd: r.root });
    assert.equal(res.code, 1, `${g.id}: ${shown(res)}`);
    const lines = res.stdout.split('\n').filter((l) => l !== '');
    assert.deepEqual(lines.map((l) => l.slice(0, l.indexOf(':'))).sort(), changes.map(([path]) => `[${g.id}] ${path}`).sort(), `${g.id}: ${res.stdout}`);
    for (const l of lines) assert.ok(l.endsWith(` — Instead: ${g.instead}`), l);
    git(r.root, ['checkout', '--quiet', '--', '.']);
  }
  const clean = bin(['check'], { cwd: r.root });
  assert.equal(clean.code, 0, shown(clean));
});

test('the guardrails see no ordinary text: each legal text in a real file of every directory under src and bin, and the allowed git commands of the judge template across line continuations, give no finding', () => {
  const r = selfRepo();
  for (const path of LEGAL_FILES) r.edit(path, (t) => `${t}\n${LEGAL.join('\n')}\n`);
  r.edit(JUDGE_TEMPLATE, (t) => t.replaceAll('git -C square2-objects cat-file -e "$HEAD^{commit}"', 'git -C square2-objects \\\n            cat-file \\\n            -e "$HEAD^{commit}"'));
  const archive = 'git -C square2-objects archive --format=tar "$BASE" "$VENDORED" | tar -x -C "$tool"';
  r.edit(JUDGE_TEMPLATE, (t) => t
    .replace(archive, 'git -C square2-objects archive --format=tar \\\n            "$BASE" "$VENDORED" | tar -x -C "$tool"')
    .replace(archive, `git -C square2-objects archive --format=tar --prefix=${pad(170)}/ "\${BASE}" "$VENDORED" | tar -x -C "$tool"`)
    .replace('- name: extract the tool of the base', '- name: archive the tool of the base')
    .replace('BASE: ${{ github.event.pull_request.base.sha }}\n', 'BASE: ${{ github.event.pull_request.base.sha }} # the commit of the base\n')
    .replace('test -f "$tool/$VENDORED/bin/square2.mjs"', 'test -f "$tool/$VENDORED/bin/square2.mjs" || { echo "::error::square2 judge cannot judge this pull request: the archive holds no tool"; exit 1; }')
    .replace(INIT, `${INIT}          git -C \\\n${' '.repeat(36)}square2-objects fetch --quiet origin\n          git -C square2-objects cat-file \\\n${' '.repeat(36)}-e "$BASE^{commit}"\n`));
  const res = bin(['check'], { cwd: r.root });
  assert.equal(res.code, 0, shown(res));
  assert.equal(res.stdout, '', 'no finding line');
});

test('no pattern of the model takes long on a long line: a line of 300,000 characters that the patterns almost match gives a verdict', () => {
  const r = selfRepo();
  const almost = "import x from export y from } from import( import(new URL( '../modelx' './a/' :(globby) { globby } from \"node:fsx\" x.globber createRequired git archive ";
  const line = almost.repeat(Math.ceil(300000 / almost.length));
  assert.ok(line.length >= 300000);
  for (const dir of ['base', 'checks', 'judge', 'kernel', 'learn', 'model', 'review', 'issues']) {
    writeFileSync(join(r.root, 'src', dir, 'long.mjs'), `${line}\n`);
  }
  const judgeAlmost = 'git -C square2-objects ls-tree "$BASE"; git -c x=y cat-file -e x | git archive --format=tar "$BASE" && uses: actions/check ';
  r.edit(JUDGE_TEMPLATE, (t) => t.replace(INIT, `${INIT}          ${judgeAlmost.repeat(Math.ceil(300000 / judgeAlmost.length))}\n`));
  const res = bin(['check'], { cwd: r.root });
  assert.equal(res.code, 0, shown(res));
  assert.doesNotMatch(`${res.stdout}${res.stderr}`, /\[S2-ENGINE-FAILED\]/);
  assert.doesNotMatch(`${res.stdout}${res.stderr}`, /\[S2-/, 'no finding and no diagnostic');
});

test('the laws of the model: exactly the fifteen guardrails of the tool, each law one sentence', () => {
  assert.deepEqual(MODEL.map((g) => g.id).sort(), [
    'S2-JUDGE-BASE-COPY', 'S2-JUDGE-BASE-ENV', 'S2-LAYER-BASE', 'S2-LAYER-CHECKS', 'S2-LAYER-CLI', 'S2-LAYER-JUDGE', 'S2-LAYER-KERNEL', 'S2-LAYER-LEARN', 'S2-LAYER-MODEL',
    'S2-LAYER-REVIEW', 'S2-LOADERS', 'S2-ONE-GLOB', 'S2-ONE-RUNNER', 'S2-ZERO-DEPS-IMPORTS', 'S2-ZERO-DEPS-KEYS',
  ]);
  for (const g of MODEL) {
    assert.match(g.law, /^\S[^\n]*\.$/, g.id);
    assert.doesNotMatch(g.law.slice(0, -1), /[.!?](?:\s|$)/, `${g.id}: one sentence`);
  }
});

/**
 * @param {string} root
 * @param {(guardrails: any[]) => any[]} change
 */
function editGuardrails(root, change) {
  const path = join(root, '.square2', 'guardrails.json');
  const doc = JSON.parse(read(path));
  doc.guardrails = change(doc.guardrails);
  writeFileSync(path, formatModelFile(doc));
}

test('the tool judges its own repository: a commit that changes no model file passes; a lower state or a removed guardrail needs an approval', () => {
  const r = selfRepo();
  r.edit('README.md', (t) => `${t}\nOne more line.\n`);
  const free = r.commit('a change of no model file');
  const pass = bin(['judge', '--base', r.base, '--head', free], { cwd: r.root });
  assert.equal(pass.code, 0, shown(pass));
  assert.match(pass.stderr, /^square2 judge: no change needs an approval$/m);
  assert.doesNotMatch(pass.stdout, /\[S2-POLICY\]/);

  const lowered = /** @type {string} */ (MODEL[0]?.id);
  git(r.root, ['checkout', '--quiet', '-b', 'lower', r.base]);
  editGuardrails(r.root, (gs) => gs.map((g) => (g.id === lowered ? { ...g, state: 'observe' } : g)));
  const lower = bin(['judge', '--base', r.base, '--head', r.commit('lower a state')], { cwd: r.root });
  assert.equal(lower.code, 1, shown(lower));
  assert.match(lower.stdout, new RegExp(`^\\[S2-POLICY\\] guardrails\\.${lowered}\\.state — `, 'm'));

  const removed = /** @type {string} */ (MODEL.at(-1)?.id);
  git(r.root, ['checkout', '--quiet', '-b', 'remove', r.base]);
  editGuardrails(r.root, (gs) => gs.filter((g) => g.id !== removed));
  const remove = bin(['judge', '--base', r.base, '--head', r.commit('remove a guardrail')], { cwd: r.root });
  assert.equal(remove.code, 1, shown(remove));
  assert.match(remove.stdout, new RegExp(`^\\[S2-POLICY\\] guardrails\\.${removed}[ .]`, 'm'));
});

/**
 * In the scratch repository, a commit without .square2 on a branch of its own, and a commit after
 * it that adds the model again: an adoption.
 * @param {ReturnType<typeof selfRepo>} r
 */
function adoption(r) {
  git(r.root, ['checkout', '--quiet', '-b', 'before', r.base]);
  git(r.root, ['rm', '-r', '--quiet', '.square2']);
  const before = r.commit('no model yet');
  git(r.root, ['checkout', '--quiet', r.base, '--', '.square2']);
  const adopt = r.commit('the model');
  return { before, adopt };
}

test('the judge against a base without .square2/policy.json is an adoption', () => {
  const r = selfRepo();
  const { before, adopt } = adoption(r);
  const res = bin(['judge', '--base', before, '--head', adopt], { cwd: r.root });
  assert.equal(res.code, 0, shown(res));
  assert.match(res.stdout, /^\[S2-ADOPTION\]/m);
});

/**
 * The text between an anchor line of docs/decisions.md and the next anchor line.
 * @param {string} id
 * @returns {string}
 */
function decision(id) {
  const text = read(join(REPO, 'docs', 'decisions.md'));
  const start = text.indexOf(`<a id="${id}"></a>`);
  assert.ok(start >= 0, id);
  const end = text.indexOf('<a id="', start + 1);
  return text.slice(start, end < 0 ? text.length : end);
}

/** @param {string} text @returns {string[]} the names in backticks */
const ticked = (text) => [...text.matchAll(/`([\w.-]+)`/g)].map((m) => String(m[1]));

/**
 * What each source may not import, by the table of docs/decisions.md#layers-and-imports: the
 * layers of its rows, plus `api.mjs` for the sentence about src/api.mjs.
 * @returns {{ layers: string[], forbidden: Record<string, string[]> }}
 */
function decisionTable() {
  const section = decision('layers-and-imports');
  const rows = section.split('\n').filter((l) => l.startsWith('| `')).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  const layers = rows.flatMap(([source]) => ticked(String(source)));
  /** @type {Record<string, string[]>} */
  const forbidden = {};
  for (const [source, allowed] of rows) {
    const group = ticked(String(source));
    const may = allowed === 'every layer' ? layers : allowed === 'nothing' ? [] : ticked(String(allowed));
    for (const layer of group) forbidden[layer] = layers.filter((l) => !may.includes(l) && !group.includes(l));
  }
  const api = /`src\/api\.mjs`[^.]*?\simports\s+((?:`\w+`(?:,\s+|\s+and\s+)?)+)\s+only/.exec(section);
  assert.ok(api, 'the sentence about src/api.mjs');
  forbidden['api.mjs'] = layers.filter((l) => !ticked(String(api[1])).includes(l));
  return { layers, forbidden };
}

/**
 * What each source may not import, by the table ALLOWED of test/layers/layers.test.mjs.
 * @param {string[]} layers
 * @returns {Record<string, string[]>}
 */
function testTable(layers) {
  return allowedTable((source, may) => layers.filter((l) => l !== source && !may.includes(l)));
}

/**
 * The sources that may not import src/api.mjs, by the table ALLOWED of test/layers/layers.test.mjs.
 * @returns {string[]}
 */
function apiForbidden() {
  const table = allowedTable((source, may) => (source !== 'api.mjs' && !may.includes('api.mjs') ? ['api.mjs'] : []));
  return Object.keys(table).filter((source) => (table[source] ?? []).length > 0).sort();
}

/**
 * For each source row of the table ALLOWED of test/layers/layers.test.mjs, what `pick` makes of
 * the source and the list that it may import.
 * @param {(source: string, may: string[]) => string[]} pick
 * @returns {Record<string, string[]>}
 */
function allowedTable(pick) {
  const text = read(join(REPO, 'test', 'layers', 'layers.test.mjs'));
  const body = text.slice(text.indexOf('const ALLOWED = {'), text.indexOf('};', text.indexOf('const ALLOWED = {')));
  /** @type {Record<string, string[]>} */
  const forbidden = {};
  for (const m of body.matchAll(/^\s*'?([\w.]+)'?: \[([^\]]*)\],?$/gm)) {
    const source = String(m[1]);
    const may = [...String(m[2]).matchAll(/'([\w.]+)'/g)].map((x) => String(x[1]));
    forbidden[source] = pick(source, may);
  }
  return forbidden;
}

test('the layers that the guardrails forbid are the layers that the table of docs/decisions.md and the table of the layer test do not allow', () => {
  const { layers, forbidden } = decisionTable();
  assert.ok(layers.length >= 8, layers.join(' '));
  const sorted = (/** @type {Record<string, string[]>} */ t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, [...v].sort()]).sort(([a], [b]) => (a < b ? -1 : 1)));
  assert.deepEqual(sorted(testTable(layers)), sorted(forbidden), 'the table of test/layers/layers.test.mjs');

  const layerIds = MODEL.filter((g) => g.proof.anchor === LAYERS_ANCHOR).map((g) => g.id);
  assert.ok(layerIds.length > 0);
  const r = selfRepo();
  const targets = [...layers, 'api.mjs'];
  const probe = (/** @type {string} */ up, /** @type {string[]} */ to) => to.map((l) => (l === 'api.mjs' ? `import { a } from '${up}api.mjs';\n` : `import { a } from '${up}${l}/x.mjs';\n`)).join('');
  /** @type {Record<string, string>} */
  const probes = { 'src/api.mjs': probe('./', layers) };
  for (const layer of layers) {
    probes[`src/${layer}/probe.mjs`] = probe('../', targets);
    probes[`src/${layer}/deep/probe.mjs`] = probe('../../', targets);
  }
  for (const [path, text] of Object.entries(probes)) {
    mkdirSync(dirname(join(r.root, path)), { recursive: true });
    writeFileSync(join(r.root, path), text);
  }
  const res = bin(['check'], { cwd: r.root });
  assert.ok(res.code === 0 || res.code === 1, shown(res));
  /** @type {Record<string, Set<string>>} */
  const found = Object.fromEntries(Object.keys(probes).map((p) => [p, new Set()]));
  for (const line of res.stdout.split('\n').filter((l) => l !== '')) {
    const m = /^\[([\w-]+)\] (\S+):(\d+) /.exec(line);
    assert.ok(m, line);
    assert.ok(layerIds.includes(String(m[1])) && String(m[2]) in found, `only the layer guardrails fire, on the probes: ${line}`);
    found[String(m[2])]?.add(/** @type {string} */ (targets[Number(m[3]) - 1]));
  }
  /** @type {Record<string, string[]>} */
  const byGuardrails = { 'api.mjs': [...(found['src/api.mjs'] ?? [])] };
  for (const layer of layers) {
    const shallow = [...(found[`src/${layer}/probe.mjs`] ?? [])].sort();
    assert.deepEqual([...(found[`src/${layer}/deep/probe.mjs`] ?? [])].sort(), shallow, `${layer}: a file in a directory below the layer`);
    byGuardrails[layer] = shallow;
  }
  const noApi = apiForbidden();
  assert.ok(noApi.length >= 6, noApi.join(' '));
  const withApi = Object.fromEntries(Object.entries(forbidden).map(([k, v]) => [k, noApi.includes(k) ? [...v, 'api.mjs'] : v]));
  assert.deepEqual(sorted(byGuardrails), sorted(withApi));
});

test('the directories under src are exactly the layers of the table, and each layer that may not import every layer is in the scope of a layer guardrail', () => {
  const { layers, forbidden } = decisionTable();
  const entries = readdirSync(join(REPO, 'src'), { withFileTypes: true });
  assert.deepEqual(entries.filter((e) => e.isDirectory()).map((e) => e.name).sort(), [...layers].sort(), 'every directory under src is a layer of docs/decisions.md#layers-and-imports');
  assert.deepEqual(entries.filter((e) => !e.isDirectory()).map((e) => e.name), ['api.mjs'], 'src/api.mjs is the one file directly under src');
  const layerGuardrails = MODEL.filter((g) => g.proof.anchor === LAYERS_ANCHOR && g.id.startsWith('S2-LAYER-'));
  for (const [source, path] of [...layers.map((l) => [l, `src/${l}/x.mjs`]), ['api.mjs', 'src/api.mjs']]) {
    const covering = layerGuardrails.filter((g) => matchAny(String(path), g.scope)).map((g) => g.id);
    const noApi = apiForbidden().includes(String(source));
    if ((forbidden[String(source)] ?? []).length === 0 && !noApi) assert.deepEqual(covering, [], `${source} may import every layer and api.mjs`);
    else assert.equal(covering.length, 1, `${source}: ${covering.join(' ')}`);
  }
});

const ACTIONS = ['actions/checkout', 'actions/setup-node', 'astral-sh/setup-uv', 'pnpm/action-setup'];
const HEAD_CHECKOUT = /actions\/checkout@|\bgit\b[^\n]*\s(?:checkout|switch|restore|worktree|reset|read-tree|checkout-index|clone)\b/;

test('square²\'s own CI: the test job installs Python 3.11 with uv before the tests and runs check after them; every action is pinned', () => {
  const job = ci.jobs.test;
  const at = (/** @type {(s: any) => boolean} */ f) => steps(job).findIndex(f);
  const uv = at((s) => String(s.uses ?? '').startsWith('astral-sh/setup-uv@'));
  const python = at((s) => s.run === 'uv python install 3.11');
  const tests = at((s) => s.run === 'npm test');
  const check = at((s) => s.run === 'node bin/square2.mjs check');
  assert.ok(uv >= 0 && python > uv && tests > python && check > tests, `${uv} ${python} ${tests} ${check}`);
  assert.equal(steps(job)[uv].with.version, '0.13.0', 'the pinned uv');
  assert.equal(steps(job).find((s) => String(s.uses ?? '').startsWith('actions/checkout@')).with['fetch-depth'], 0, 'check loads the model: the full history');
  const source = read(join(REPO, '.github', 'workflows', 'ci.yml'));
  const uses = source.split('\n').filter((l) => /\buses:/.test(l));
  for (const l of uses) assert.match(l, /^\s*-?\s*uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, l.trim());
  assert.deepEqual([...new Set(uses.map((l) => String(/uses: ([\w.-]+\/[\w.-]+)@/.exec(l)?.[1])))].sort(), ACTIONS, 'only the actions that the workflow used before');
});

test('square²\'s own CI: the judge job runs on pull requests, checks out nothing, holds no token outside the fetch step (none at all) and fetches the full history', () => {
  const job = ci.jobs.judge;
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.ok(Object.keys(ci.on).includes('pull_request'));
  assert.deepEqual(steps(job).filter((s) => HEAD_CHECKOUT.test(`${s.uses ?? ''}\n${String(s.run ?? '').replace(/\\\n\s*/g, ' ')}`)), [], 'nothing is checked out');
  const holders = steps(job).filter((s) => /github\.token|GITHUB_TOKEN|GH_TOKEN|ACTIONS_RUNTIME_TOKEN|secrets\./.test(JSON.stringify(s)));
  assert.deepEqual(holders.map((s) => s.name), [], 'the repository is public: no step holds a token, so none holds one outside the fetch step');
  assert.doesNotMatch(JSON.stringify(job.env ?? {}), /token|secrets\./i);
  const lines = steps(job).flatMap((s) => String(s.run ?? '').replace(/\\\n\s*/g, ' ').split('\n')).map((l) => l.trim());
  const fetches = lines.filter((l) => /\bgit\b.*\sfetch\s/.test(l));
  assert.equal(fetches.length, 1);
  assert.doesNotMatch(String(fetches[0]), /--depth|--shallow|--deepen|--filter|--unshallow/, 'the full history');
  assert.deepEqual(lines.filter((l) => /\$\{?HEAD\b/.test(l)).map((l) => /(?:square2-objects|square2\.mjs") (fetch|cat-file|judge) /.exec(l)?.[1]), ['fetch', 'cat-file', 'judge'], 'the head is fetched, tested as an object and given to judge --head');
  const extract = lines.find((l) => / archive /.test(l));
  assert.equal(extract, 'git -C square2-objects archive --format=tar "$BASE" bin src schemas prompts templates LICENSE package.json | tar -x -C "$tool"');
});

/**
 * Run the judge job of ci.yml against the scratch repository as its origin.
 * @param {string} root the scratch repository
 * @param {string} base
 * @param {string} head
 */
function runJudgeJob(root, base, head) {
  const run = tempDir('square2-self-ci-');
  const work = join(run, 'work');
  const temp = join(run, 'temp');
  mkdirSync(work);
  mkdirSync(temp);
  const values = {
    'github.server_url': `file://${dirname(root)}`,
    'github.repository': 'repo',
    'github.event.pull_request.base.sha': base,
    'github.event.pull_request.head.sha': head,
  };
  const r = runSteps(steps(ci.jobs.judge), { cwd: work, values, env: { RUNNER_TEMP: temp, SQUARE2_TODAY: TODAY } });
  assert.deepEqual(readdirSync(join(work, 'square2-objects')), ['.git'], 'no file of either tree is checked out');
  return { ...r, temp };
}

test('square²\'s own CI: the judge job runs the tool of the base on the pull request: a free change passes, a weaker model fails, an adoption passes without a tool', () => {
  const r = selfRepo();
  r.edit('README.md', (t) => `${t}\nOne more line.\n`);
  const free = r.commit('a change of no model file');
  const pass = runJudgeJob(r.root, r.base, free);
  assert.equal(pass.code, 0, `${pass.stdout}${pass.stderr}`);
  assert.match(pass.stderr, /^square2 judge: no change needs an approval$/m);
  assert.deepEqual(readdirSync(join(pass.temp, 'square2-base')).sort(), ['LICENSE', 'bin', 'package.json', 'prompts', 'schemas', 'src', 'templates'], 'the copy of the base');

  const lowered = /** @type {string} */ (MODEL[0]?.id);
  git(r.root, ['checkout', '--quiet', '-b', 'lower', r.base]);
  editGuardrails(r.root, (gs) => gs.map((g) => (g.id === lowered ? { ...g, state: 'observe' } : g)));
  const weak = runJudgeJob(r.root, r.base, r.commit('lower a state'));
  assert.equal(weak.code, 1, `${weak.stdout}${weak.stderr}`);
  assert.match(weak.stdout, new RegExp(`^\\[S2-POLICY\\] guardrails\\.${lowered}\\.state — `, 'm'));
  assert.match(weak.stdout, /^::error::square2 judge: a change without an approval at the base/m);

  const { before, adopt } = adoption(r);
  const adopted = runJudgeJob(r.root, before, adopt);
  assert.equal(adopted.code, 0, `${adopted.stdout}${adopted.stderr}`);
  assert.equal(adopted.stdout.split('\n').filter((l) => l.startsWith('[S2-ADOPTION]')).length, 1);
  assert.deepEqual(adopted.ran, ['fetch the base and the head as objects', 'look for the model of the base'], 'no tool runs');
  assert.deepEqual(readdirSync(adopted.temp), [], 'no tool is extracted');
});

test('square²\'s own CI: the judge job extracts only the base, gives the head only to the fetch and the judge, and holds nothing that the guardrail of the judge template refuses', () => {
  const job = ci.jobs.judge;
  const lines = steps(job).flatMap((s) => String(s.run ?? '').replace(/\\\n\s*/g, ' ').split('\n')).map((l) => l.trim());
  const archives = lines.filter((l) => /\barchive\b/.test(l) && /\bgit\b/.test(l));
  const untars = lines.filter((l) => /\btar\b[^|]*\s-x/.test(l));
  assert.equal(archives.length, 1, archives.join('\n'));
  assert.equal(untars.length, 1, untars.join('\n'));
  assert.match(String(archives[0]), /^git -C square2-objects archive --format=tar "\$BASE" [^$|]*\| tar -x -C "\$tool"$/, 'one archive of the base, one tar -x of it');
  const holders = steps(job).filter((s) => /pull_request\.head|head_ref|\.head\b/.test(JSON.stringify(s)));
  assert.deepEqual(holders.map((s) => s.name), ['fetch the base and the head as objects', 'square2 judge'], 'the head commit, under any name');
  const source = read(join(REPO, '.github', 'workflows', 'ci.yml'));
  const judgeSource = source.slice(source.indexOf('\n  judge:\n'));
  assert.ok(judgeSource.length > 100);
  const guard = /** @type {any} */ (MODEL.find((g) => g.id === 'S2-JUDGE-BASE-COPY')).check.options;
  assert.doesNotMatch(judgeSource, new RegExp(guard.pattern, guard.flags ?? ''), 'the pattern of S2-JUDGE-BASE-COPY finds nothing in the judge job of ci.yml');
  const env = /** @type {any} */ (MODEL.find((g) => g.id === 'S2-JUDGE-BASE-ENV')).check.options;
  assert.doesNotMatch(judgeSource, new RegExp(env.pattern, env.flags ?? ''), 'the pattern of S2-JUDGE-BASE-ENV finds nothing in the judge job of ci.yml');
  const step = steps(job).find((s) => s.name === 'square2 judge');
  assert.deepEqual(Object.entries(step.env).filter(([, v]) => /head/.test(String(v))).map(([k]) => k), ['HEAD']);
  const HEAD_COMMIT = /pull_request\.head|head_ref|\.head\b|\bhead\.sha\b/;
  assert.doesNotMatch(JSON.stringify(job.env ?? {}), HEAD_COMMIT, 'the env of the job names no commit of the head');
  assert.doesNotMatch(JSON.stringify(ci.env ?? {}), HEAD_COMMIT, 'the env of the workflow names no commit of the head');
});

test('square²\'s own CI: the judge job cannot judge a base whose .square2 is a file, with its ::error:: line', () => {
  const r = selfRepo();
  git(r.root, ['checkout', '--quiet', '-b', 'square2-file', r.base]);
  git(r.root, ['rm', '-r', '--quiet', '.square2']);
  writeFileSync(join(r.root, '.square2'), 'not a directory\n');
  const base = r.commit('a base whose .square2 is a file');
  r.edit('README.md', (t) => `${t}\nOne more line.\n`);
  const head = r.commit('a change of no model file');
  const res = runJudgeJob(r.root, base, head);
  assert.equal(res.code, 1, `${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /^::error::square2 judge cannot judge this pull request: \.square2 of the base is no directory$/m);
  assert.deepEqual(res.ran, ['fetch the base and the head as objects', 'look for the model of the base'], 'no tool is extracted and none runs');
  assert.deepEqual(readdirSync(res.temp), [], 'nothing is extracted');
});

test('square²\'s own CI: the judge job cannot judge a base with the model whose tool lacks a listed path, with the ::error:: line of the other steps', () => {
  const r = selfRepo();
  git(r.root, ['checkout', '--quiet', '-b', 'no-prompts', r.base]);
  git(r.root, ['rm', '-r', '--quiet', 'prompts']);
  const base = r.commit('a base without prompts');
  r.edit('README.md', (t) => `${t}\nOne more line.\n`);
  const head = r.commit('a change of no model file');
  const res = runJudgeJob(r.root, base, head);
  assert.equal(res.code, 1, `${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /^::error::square2 judge cannot judge this pull request: the tool of the base cannot be extracted from it$/m);
  assert.deepEqual(res.ran, ['fetch the base and the head as objects', 'look for the model of the base', 'extract the tool of the base'], 'the judge does not run');
});
