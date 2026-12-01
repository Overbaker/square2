import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatModelFile } from '../../src/model/load.mjs';
import { VIOLATION, cli, shown, simpleRepo, snapshot, write } from '../support/cli-fixture.mjs';
import { impactRepo } from '../support/impact-fixture.mjs';
import { cleanup, decision, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { REGISTRY, itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { registry } from '../support/registry-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';
import { copyMiniRepoV2, edit } from '../support/pipeline-fixture.mjs';

after(cleanup);

const BEGIN = '<!-- square2:begin enforcement -->';
const END = '<!-- square2:end enforcement -->';

/** A guardrail that a registry generator writes into .square2/guardrails.generated.json. */
const GENERATED = {
  schema_version: 2,
  guardrails: [{ id: 'S2-GEN-RUN', kind: 'external', state: 'enforce', layer: 'tests', class: 'invariant', level: 3, owner: 'team-core', law: 'The generated law holds.', proof: decision('S2-GEN-RUN', 'tests-run'), check: { external: 'test', command: 'npm test' } }],
};

const GUARDRAILS_GENERATOR = `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[process.argv.length - 1];
mkdirSync(join(out, '.square2'), { recursive: true });
writeFileSync(join(out, '.square2', 'guardrails.generated.json'), ${JSON.stringify(formatModelFile(GENERATED))});
`;

/** A repository with two registries, one of which writes .square2/guardrails.generated.json, and an enforcement block. */
function generatedRepo() {
  const repo = pipelineRepo({
    guardrails: [engineGuardrail(), { ...builtin(REGISTRY), proof: decision(REGISTRY, 'units') }],
    registries: [itemsRegistry(), registry('reg-gen', { sources: ['gen/guardrails.mjs'], generator: { argv: ['node', 'gen/guardrails.mjs', '{out}'] }, outputs: ['.square2/guardrails.generated.json'] })],
    files: { 'gen/guardrails.mjs': GUARDRAILS_GENERATOR, 'AGENTS.md': `# Agents\n\n${BEGIN}\n${END}\n` },
    edit: (m) => {
      m.policy.enforcement_file = 'AGENTS.md';
      m.files['docs/decisions.md'] += '\n<a id="units"></a>\n<a id="tests-run"></a>\n';
    },
  });
  repo.commit('registries');
  return repo;
}

test('generate runs the generators, loads the model again and writes the enforcement block with the generated guardrail', async () => {
  const repo = generatedRepo();
  const before = await cli(['check'], { cwd: repo.root });
  assert.equal(before.code, 1, shown(before));
  assert.match(before.stdout, /^\[ARCH-REGISTRY\] \.square2\/guardrails\.generated\.json is produced by registry reg-gen but is missing from the work tree — Instead: run square2 generate/m);
  const r = await cli(['generate'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, '?? .square2/guardrails.generated.json\n', 'the git status of the outputs');
  assert.match(r.stderr, /^registry reg-gen: generated in place$/m);
  assert.match(r.stderr, /^square2 generate: wrote the enforcement block of AGENTS\.md$/m);
  const agents = readFileSync(join(repo.root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^\| `S2-GEN-RUN` \| enforce \| The generated law holds\. \| `npm test` \|$/m, agents);
  assert.match(agents, /^\| `S2-NO-VENDOR` \| enforce \| /m);
  repo.git(['add', '-A']);
  assert.equal((await cli(['check'], { cwd: repo.root })).code, 0);
  const again = await cli(['generate'], { cwd: repo.root });
  assert.equal(again.code, 0, shown(again));
  assert.match(again.stderr, /square2 generate: the enforcement block is up to date$/m);
});

test('generate: a failing generator is exit 1 with one ARCH-REGISTRY line, and the block is not written', async () => {
  const repo = generatedRepo();
  repo.put('gen/guardrails.mjs', 'process.stderr.write("broken\\n");\nprocess.exit(3);\n');
  repo.commit('break');
  const before = readFileSync(join(repo.root, 'AGENTS.md'), 'utf8');
  const r = await cli(['generate'], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[ARCH-REGISTRY\] .*registry reg-gen: the generator failed/m);
  assert.match(r.stderr, /^registry reg-gen: broken$/m);
  assert.equal(readFileSync(join(repo.root, 'AGENTS.md'), 'utf8'), before);
});

test('generate on an invalid model is exit 2 and runs nothing', async () => {
  const repo = generatedRepo();
  write(repo.root, '.square2/policy.json', '{');
  const r = await cli(['generate'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-MODEL\] /);
  assert.equal(existsSync(join(repo.root, '.square2', 'guardrails.generated.json')), false);
});

test('explain <path> and explain --guardrail <id>, each as lines and as JSON; a path is relative to the current directory', async () => {
  const dir = copyMiniRepoV2();
  const before = snapshot(dir);
  const path = await cli(['explain', 'apps/web/src/db.ts'], { cwd: dir });
  assert.equal(path.code, 0, shown(path));
  assert.match(path.stdout, /^path apps\/web\/src\/db\.ts$/m);
  assert.match(path.stdout, /^guardrail S2-DEP-NO-VENDOR \(enforce\): Application code does not import vendor SDKs\.$/m);
  const nested = await cli(['explain', 'src/db.ts'], { cwd: join(dir, 'apps', 'web') });
  assert.equal(nested.stdout, path.stdout);
  const json = await cli(['explain', 'apps/web/src/db.ts', '--json'], { cwd: dir });
  assert.equal(json.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(json.stdout).path, 'apps/web/src/db.ts');
  const g = await cli(['explain', '--guardrail', 'S2-ROUTE-LANES'], { cwd: dir });
  assert.equal(g.code, 0, shown(g));
  assert.match(g.stdout, /^guardrail S2-ROUTE-LANES \(engine, enforce\)$/m);
  assert.match(g.stdout, /^proof decision docs\/decisions\.md#s2-route-lanes$/m);
  const gj = await cli(['explain', '--guardrail=S2-ROUTE-LANES', '--json'], { cwd: dir });
  assert.deepEqual(JSON.parse(gj.stdout).proof, { kind: 'decision', anchor: 'docs/decisions.md#s2-route-lanes' });
  const unknown = await cli(['explain', '--guardrail', 'S2-NOPE'], { cwd: dir });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stdout, /^\[S2-USAGE\] the model has no guardrail "S2-NOPE"/);
  const outside = await cli(['explain', '../elsewhere.ts'], { cwd: dir });
  assert.equal(outside.code, 2);
  assert.match(outside.stdout, /^\[S2-USAGE\] the path "\.\.\/elsewhere\.ts" lies outside the repository/);
  assert.deepEqual(snapshot(dir), before);
});

test('get prints one top-level scalar of policy.json; unset is exit 1; a list is exit 2', async () => {
  const repo = simpleRepo();
  const branch = await cli(['get', 'branch'], { cwd: repo.root });
  assert.deepEqual([branch.code, branch.stdout], [0, 'main\n']);
  const ttl = await cli(['get', 'max_exception_ttl_days'], { cwd: repo.root });
  assert.deepEqual([ttl.code, ttl.stdout], [0, '90\n']);
  const unset = await cli(['get', 'vendored_path'], { cwd: repo.root });
  assert.deepEqual([unset.code, unset.stdout], [1, '']);
  const missing = await cli(['get', 'no_such_key'], { cwd: repo.root });
  assert.equal(missing.code, 1);
  const list = await cli(['get', 'approvers'], { cwd: repo.root });
  assert.equal(list.code, 2);
  assert.deepEqual([list.stdout, /^\[S2-USAGE\] the policy key "approvers" is no scalar/.test(list.stderr)], ['', true], shown(list));
  const outside = await cli(['get', 'branch'], { cwd: tempDir('square2-cli-get-') });
  assert.equal(outside.code, 2);
  assert.deepEqual([outside.stdout, /^\[S2-MODEL\] \.square2\/policy\.json cannot be read \(ENOENT\)/.test(outside.stderr)], ['', true], shown(outside));
});

test('baseline show prints the counts of each guardrail and the total', async () => {
  const dir = copyMiniRepoV2();
  const r = await cli(['baseline', 'show'], { cwd: dir });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'S2-DEP-NO-VENDOR 1\nS2-PY-BANNED-IMPORT 1\nS2-SUPPRESS-BARE 2\nS2-SUPPRESS-UNREGISTERED 3\ntotal 7\n');
});

test('Grow without an approval: baseline grow --approval A-9 exits 2 and writes nothing', async () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/store.ts', "import { WebSocket } from 'ws';\n");
  const before = snapshot(dir);
  const r = await cli(['baseline', 'grow', '--approval', 'A-9'], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] \.square2\/approvals\.json has no record "A-9", so the baseline cannot grow — Instead: /);
  assert.deepEqual(snapshot(dir), before);
});

test('baseline grow with an approval of approvals.json adds the new findings, and check then passes', async () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/store.ts', "import { WebSocket } from 'ws';\n");
  assert.equal((await cli(['check'], { cwd: dir, fakes: true })).code, 1);
  const r = await cli(['baseline', 'grow', '--approval', 'A-0001'], { cwd: dir, fakes: true });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'baseline: 7 -> 8 entries (approval A-0001)\n');
  const text = readFileSync(join(dir, '.square2', 'baseline.json'), 'utf8');
  assert.ok(text.includes('"path": "apps/web/src/store.ts"'));
  assert.deepEqual(readdirSync(join(dir, '.square2')).filter((n) => n.endsWith('.tmp')), []);
  assert.equal((await cli(['check'], { cwd: dir, fakes: true })).code, 0);
});

test('baseline shrink and grow refuse while check cannot give a verdict, and write nothing', async () => {
  const dir = copyMiniRepoV2();
  write(dir, '.square2/fixtures/S2-ROUTE-LANES/bad/routes/router.txt', 'orders.created fast\n');
  for (const args of [['baseline', 'shrink'], ['baseline', 'grow', '--approval', 'A-0001']]) {
    const before = snapshot(dir);
    const r = await cli(args, { cwd: dir, fakes: true });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-SELFTEST\] S2-ROUTE-LANES did not fire/m);
    assert.match(r.stdout, new RegExp(`^\\[S2-USAGE\\] baseline ${args[1]} refused while check cannot give a verdict`, 'm'));
    assert.deepEqual(snapshot(dir), before);
  }
});

test('selftest: exit 0 when every fixture behaves, exit 2 naming a guardrail that fires on its good fixture', async () => {
  const dir = copyMiniRepoV2();
  const ok = await cli(['selftest'], { cwd: dir, fakes: true });
  assert.equal(ok.code, 0, shown(ok));
  assert.equal(ok.stdout, '');
  assert.match(ok.stderr, /^square2: selftest ok \(6 engine guardrails fired on their bad fixtures and not on their good ones\)$/m);
  const only = await cli(['selftest', '--only', 'S2-ROUTE-*'], { cwd: dir, fakes: true });
  assert.match(only.stderr, /selftest ok \(1 engine guardrails/);
  write(dir, '.square2/fixtures/S2-LINT-NO-CONSOLE/good/apps/x/a.ts', 'console.log(1);\n');
  const bad = await cli(['selftest'], { cwd: dir, fakes: true });
  assert.equal(bad.code, 2, shown(bad));
  assert.match(bad.stdout, /^\[S2-SELFTEST\] S2-LINT-NO-CONSOLE fired on \.square2\/fixtures\/S2-LINT-NO-CONSOLE\/good\/ /m);
});

test('selftest with a guardrail whose proof is missing is exit 2 with S2-MODEL', async () => {
  const dir = copyMiniRepoV2();
  edit(dir, 'docs/decisions.md', (t) => t.replace('<a id="s2-route-lanes"></a>', ''));
  const r = await cli(['selftest'], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-MODEL\] .*S2-ROUTE-LANES/m);
});

test('journeys --out writes the index and the catalogue below the directory, and nothing into the tree', async () => {
  const repo = impactRepo();
  const out = tempDir('square2-cli-journeys-');
  const before = snapshot(repo.root);
  const r = await cli(['journeys', '--out', out, '--catalog', 'generated/journeys.json'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stderr, 'square2 journeys: 3 journey(s) written\n');
  const catalog = JSON.parse(readFileSync(join(out, 'generated', 'journeys.json'), 'utf8'));
  assert.deepEqual(catalog.map((/** @type {any} */ j) => j.id), ['first', 'second', 'third']);
  assert.match(readFileSync(join(out, 'journeys', 'README.md'), 'utf8'), /^# Verification journeys$/m);
  assert.deepEqual(snapshot(repo.root), before);
  const plain = tempDir('square2-cli-journeys-');
  assert.equal((await cli(['journeys', '--out', plain], { cwd: repo.root })).code, 0);
  assert.ok(existsSync(join(plain, 'journeys.json')), 'the default catalogue');
});

test('check, selftest, explain, ledger and get write nothing into the tree', async () => {
  const repo = simpleRepo();
  repo.put('src/b.ts', VIOLATION);
  const before = snapshot(repo.root);
  for (const args of [['check'], ['selftest'], ['explain', 'src/b.ts'], ['ledger', '--check'], ['get', 'branch'], ['baseline', 'show'], ['exceptions', 'lint']]) {
    await cli(args, { cwd: repo.root });
    assert.deepEqual(snapshot(repo.root), before, args.join(' '));
  }
});
