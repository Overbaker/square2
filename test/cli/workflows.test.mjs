// Workflow templates and square²'s own CI: structural lint (P19, YAML part) and CLI consistency.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { budgetConfig } from '../../src/issues/budget.mjs';
import { readModelTexts } from '../../src/model/load.mjs';
import { reviewConfig } from '../../src/review/prepare.mjs';
import { USAGE } from '../../src/cli/main.mjs';
import { REPO, bin, reportErrors, shown, toolSource } from '../support/cli-fixture.mjs';
import { hookRepo, judgeOrigin, logged, runSteps, shellOf, standIn, vendoredOrigin } from '../support/cli-templates.mjs';
import { cleanup, git, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const T = join(REPO, 'templates', 'consumer');
const read = (/** @type {string} */ p) => readFileSync(p, 'utf8');
const GATE = join(T, '.github', 'workflows', 'square2-gate.yml');
const REVIEW = join(T, '.github', 'workflows', 'square2-review.yml');
const JUDGE = join(T, '.github', 'workflows', 'square2-judge.yml');
const HOOK = join(T, '.githooks', 'pre-push');
const CI = join(REPO, '.github', 'workflows', 'ci.yml');

/**
 * Minimal YAML reader for the subset these workflows use: block maps and
 * lists, `- key: v` list items, block scalars (`|`, `>-`), `[a, b]` and `{}`
 * flow values, quoted and plain scalars, comments.
 * @param {string} src
 * @returns {any}
 */
export function parseYaml(src) {
  const lines = src.split('\n');
  let i = 0;
  const indentOf = (/** @type {string} */ l) => l.length - l.trimStart().length;
  /** @param {string} l */
  const uncomment = (l) => {
    let q = '';
    for (let k = 0; k < l.length; k++) {
      const c = l[k];
      if (q) {
        if (c === q) q = '';
      } else if (c === '"' || c === "'") q = c;
      else if (c === '#' && (k === 0 || /\s/.test(l[k - 1]))) return l.slice(0, k).trimEnd();
    }
    return l.trimEnd();
  };
  const skip = () => {
    while (i < lines.length && uncomment(lines[i]).trim() === '') i++;
  };
  /** @param {string} v */
  const scalar = (v) => {
    const t = v.trim();
    if (t === '{}') return {};
    if (t === '[]') return [];
    if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1).split(',').map((x) => scalar(x));
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
    if (t === 'true' || t === 'false') return t === 'true';
    if (/^-?\d+$/.test(t)) return Number(t);
    return t;
  };
  /** @param {number} ind */
  const block = (ind) => {
    /** @type {string[]} */
    const out = [];
    let base = -1;
    while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > ind)) {
      if (lines[i].trim() !== '' && base < 0) base = indentOf(lines[i]);
      out.push(lines[i].trim() === '' ? '' : lines[i].slice(base));
      i++;
    }
    return out.join('\n').replace(/\n*$/, '\n');
  };
  /** @param {number} ind @returns {any} */
  const node = (ind) => {
    skip();
    if (i >= lines.length) return null;
    const t = uncomment(lines[i]).trim();
    return t === '-' || t.startsWith('- ') ? list(ind) : map(ind);
  };
  /** @param {number} ind */
  const map = (ind) => {
    /** @type {Record<string, any>} */
    const out = {};
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== ind) return out;
      const text = uncomment(lines[i]).trim();
      if (text.startsWith('- ')) return out;
      const m = /^("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*))?$/.exec(text);
      if (!m) throw new Error(`line ${i + 1}: cannot parse ${JSON.stringify(text)}`);
      const key = /** @type {string} */ (scalar(m[1]));
      const rest = (m[2] ?? '').trim();
      i++;
      if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
        const b = block(ind);
        out[key] = rest.startsWith('>') ? b.replace(/\n(?!$)/g, ' ').trim() : b;
      } else if (rest === '') {
        skip();
        out[key] = i < lines.length && indentOf(lines[i]) > ind ? node(indentOf(lines[i])) : null;
      } else out[key] = scalar(rest);
    }
  };
  /** @param {number} ind */
  const list = (ind) => {
    /** @type {any[]} */
    const out = [];
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== ind) return out;
      const text = uncomment(lines[i]).trim();
      if (!(text === '-' || text.startsWith('- '))) return out;
      const content = text.slice(1).trim();
      if (content === '') {
        i++;
        skip();
        out.push(node(indentOf(lines[i])));
      } else if (/^("[^"]*"|'[^']*'|[^'"{[][^:]*?):(\s|$)/.test(content)) {
        lines[i] = ' '.repeat(ind + 2) + content;
        out.push(map(ind + 2));
      } else {
        out.push(scalar(content));
        i++;
      }
    }
  };
  return node(0);
}

const gate = parseYaml(read(GATE));
const review = parseYaml(read(REVIEW));
const ci = parseYaml(read(CI));
const judge = parseYaml(read(JUDGE));
const steps = (/** @type {any} */ job) => /** @type {any[]} */ (job.steps ?? []);
const text = (/** @type {any} */ v) => JSON.stringify(v);

test('the YAML reader handles the constructs the templates use', () => {
  const y = parseYaml("a: 1 # c\nb:\n  - x\n  - k: v\n    l: '#not'\nc: |\n  echo 1 # kept\n  two\nd: [p, q]\ne: {}\nf: >-\n  one\n  two\n");
  assert.deepEqual(y, { a: 1, b: ['x', { k: 'v', l: '#not' }], c: 'echo 1 # kept\ntwo\n', d: ['p', 'q'], e: {}, f: 'one two' });
  assert.equal(review.jobs.analyze.permissions && Object.keys(review.jobs.analyze.permissions).length, 0);
});

test('P19: the analyze job has permissions: {}, no checkout, no GitHub token; guard-env runs before the model', () => {
  const a = review.jobs.analyze;
  assert.deepEqual(a.permissions, {}, 'permissions: {}');
  assert.ok(!steps(a).some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@')), 'no checkout');
  assert.doesNotMatch(text(a), /GITHUB_TOKEN|GH_TOKEN|github\.token|ACTIONS_RUNTIME_TOKEN/, 'no GitHub token reference');
  const runs = steps(a).map((s) => String(s.run ?? ''));
  const guard = runs.findIndex((r) => /square2\.mjs review guard-env/.test(r));
  const model = runs.findIndex((r) => /square2\.mjs review run /.test(r));
  assert.ok(guard >= 0 && model > guard, 'guard-env before review run');
  assert.ok(runs.some((r) => /npm install --global --ignore-scripts @openai\/codex@0\.171\.0$/.test(r.trim())), 'pinned codex');
  const run = steps(a)[model];
  assert.deepEqual(Object.keys(run.env).sort(), ['SQ2_AZURE_OPENAI_API_KEY', 'SQ2_AZURE_OPENAI_ENDPOINT', 'SQ2_LLM_BASE_URL', 'SQ2_LLM_RETRIES', 'SQ2_REVIEW_FALLBACK_MODEL', 'SQ2_REVIEW_MODEL']);
  assert.equal(run.env.SQ2_LLM_BASE_URL, '${{ vars.SQ2_LLM_BASE_URL }}');
  assert.equal(run.env.SQ2_LLM_RETRIES, '${{ vars.SQ2_LLM_RETRIES }}');
  assert.equal(a['runs-on'], "${{ vars.SQ2_ANALYZE_RUNS_ON != '' && fromJSON(vars.SQ2_ANALYZE_RUNS_ON) || 'ubuntu-latest' }}", 'only analyze may move to a self-hosted runner');
  assert.equal(review.jobs.prepare['runs-on'], 'ubuntu-latest');
  assert.equal(review.jobs.publish['runs-on'], 'ubuntu-latest');
  assert.equal(run.env.SQ2_AZURE_OPENAI_API_KEY, '${{ secrets.SQ2_AZURE_OPENAI_API_KEY }}');
  assert.equal(run.env.SQ2_AZURE_OPENAI_ENDPOINT, '${{ vars.SQ2_AZURE_OPENAI_ENDPOINT }}');
  assert.equal(a.if, "needs.prepare.outputs.skip == 'false'");
  const upload = steps(a).find((s) => String(s.uses).startsWith('actions/upload-artifact@'));
  assert.deepEqual(upload.with.path.trim().split('\n').map((/** @type {string} */ p) => p.trim()), ['square2-analysis/result.json', 'square2-analysis/result.call-*.json', 'square2-analysis/resolutions.json', 'square2-analysis/candidates.json', 'square2-analysis/usage.json'], 'only the analysis files publish trusts');
});

test('secrets are referenced only in the analyze job (and CI\'s word list); tokens only where issues are read or written', () => {
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['review', review], ['ci', ci]])) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      const t = text(job);
      if (name === 'ci') assert.doesNotMatch(t, /secrets\.(?!SQ2_FORBIDDEN_PATTERN\b)/, 'ci uses only the word-list secret');
      else if (!(name === 'review' && id === 'analyze')) assert.doesNotMatch(t, /secrets\./, `${name}.${id} references no secret`);
      const token = /github\.token|GITHUB_TOKEN|secrets\.GITHUB_TOKEN/.test(t);
      const may = (name === 'gate' && id === 'publish') || (name === 'review' && (id === 'prepare' || id === 'publish'));
      if (!may) assert.ok(!token, `${name}.${id} has no GitHub token`);
    }
  }
  const tokenSteps = steps(gate.jobs.publish).filter((s) => text(s).includes('GITHUB_TOKEN'));
  assert.equal(tokenSteps.length, 1, 'the gate token is in the publish-gate step only');
  assert.match(String(tokenSteps[0].run), /publish-gate/);
  assert.doesNotMatch(read(REVIEW).replace(/^\s*#.*$/gm, ''), /secrets\.(?!SQ2_AZURE_OPENAI_API_KEY\b)/);
});

test('permissions per job: check read-only, publish jobs issues: write, review prepare issues: read', () => {
  assert.deepEqual(gate.permissions, {});
  assert.deepEqual(review.permissions, {});
  assert.deepEqual(gate.jobs.check.permissions, { contents: 'read' });
  assert.deepEqual(gate.jobs.publish.permissions, { contents: 'read', issues: 'write' });
  assert.deepEqual(review.jobs.prepare.permissions, { contents: 'read', issues: 'read' });
  assert.deepEqual(review.jobs.publish.permissions, { contents: 'read', issues: 'write', actions: 'read' });
  for (const job of [gate.jobs.check, gate.jobs.publish, review.jobs.prepare, review.jobs.publish]) {
    for (const s of steps(job).filter((x) => String(x.uses).startsWith('actions/checkout@'))) assert.equal(s.with['persist-credentials'], false);
  }
  assert.equal(steps(gate.jobs.check).find((s) => String(s.uses).startsWith('actions/checkout@')).with['fetch-depth'], 0);
  assert.equal(steps(review.jobs.prepare).find((s) => String(s.uses).startsWith('actions/checkout@')).with['fetch-depth'], 0);
  assert.equal(steps(review.jobs.publish).find((s) => String(s.uses).startsWith('actions/checkout@')).with['fetch-depth'], 0);
});

test('every uses: is pinned to a full commit SHA with a version comment (commented examples too)', () => {
  for (const file of [GATE, REVIEW, CI]) {
    const uses = read(file).split('\n').filter((l) => /^\s*#?\s*-?\s*uses:/.test(l));
    assert.ok(uses.length > 0, file);
    for (const l of uses) assert.match(l, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${l.trim()}`);
  }
});

test('concurrency: gate checks cancel per ref; gate publications and reviews each run one at a time, never cancelled', () => {
  assert.equal(gate.concurrency, undefined, 'no workflow-level group: cancelling a check must not cancel a publication');
  assert.deepEqual(gate.jobs.check.concurrency, { group: 'square2-gate-${{ github.ref }}', 'cancel-in-progress': true });
  assert.deepEqual(gate.jobs.publish.concurrency, { group: 'square2-gate-publish-${{ github.repository }}', 'cancel-in-progress': false });
  assert.equal(gate.jobs.publish.needs, 'check');
  assert.deepEqual(review.concurrency, { group: 'square2-review-${{ github.repository }}', 'cancel-in-progress': false }, 'the review: the only writer of the state body');
  for (const job of Object.values(review.jobs)) assert.equal(/** @type {any} */ (job).concurrency, undefined, 'no job-level group inside the review (it would wait on itself)');
  assert.notEqual(gate.jobs.publish.concurrency.group, review.concurrency.group, 'gate publications never queue behind a review');
});

test('no ${{ inputs.* }} or event text is interpolated into a run script; dispatch range inputs go together', () => {
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['review', review], ['ci', ci]])) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const st of steps(job)) {
        if (typeof st.run === 'string') assert.doesNotMatch(st.run, /\$\{\{/, `${name}.${id}: ${st.name ?? st.run.slice(0, 40)} uses env, not expressions`);
      }
    }
  }
  const prep = String(steps(review.jobs.prepare).find((s) => s.id === 'prepare').run);
  for (const line of ['if [ -n "$FROM" ] && [ -n "$TO" ]; then', 'set -- "$@" --from "$FROM" --to "$TO"', 'elif [ -n "$FROM" ] || [ -n "$TO" ]; then', 'echo "::error::the inputs from and to go together: give both for an explicit range, or neither"']) {
    assert.ok(prep.includes(line), line);
  }
  assert.ok(prep.indexOf('exit 1') > prep.indexOf('elif') && prep.indexOf('exit 1') < prep.indexOf('node tools/square2'), 'one input alone fails before prepare runs');
  const env = steps(review.jobs.prepare).find((s) => s.id === 'prepare').env;
  assert.equal(env.FROM, '${{ inputs.from }}');
  assert.equal(env.TO, '${{ inputs.to }}');
});

test('the review reviews the configured branch: prepare resolves it with get, publish checks it out', () => {
  assert.equal(review.jobs.prepare.if, "github.event_name == 'workflow_dispatch' || vars.SQ2_REVIEW_ENABLED == 'true'", 'dispatch works while disabled (pilot); the schedule needs the variable');
  const branch = steps(review.jobs.prepare).find((s) => s.id === 'branch');
  assert.match(branch.run, /node tools\/square2\/bin\/square2\.mjs get branch/);
  assert.match(branch.run, /git check-ref-format --branch "\$branch"/);
  assert.match(branch.run, /git checkout --quiet --detach "refs\/remotes\/origin\/\$branch"/);
  const ids = steps(review.jobs.prepare).map((s) => s.id ?? s.uses ?? s.name);
  assert.ok(ids.indexOf('branch') < ids.indexOf('prepare'));
  assert.equal(steps(review.jobs.prepare).find((s) => s.id === 'prepare').env.BRANCH, '${{ steps.branch.outputs.branch }}');
  assert.equal(review.jobs.prepare.outputs.branch, '${{ steps.branch.outputs.branch }}');
  assert.equal(steps(review.jobs.publish).find((s) => String(s.uses).startsWith('actions/checkout@')).with.ref, '${{ needs.prepare.outputs.branch }}');
});

test('CONSUMER examples: full pnpm install with the store cache, pinned setup-uv, ruff pinned in the config, expected minutes', () => {
  const g = read(GATE);
  assert.match(g, /# - run: pnpm install --frozen-lockfile\n/);
  assert.match(g, /#     cache: pnpm/);
  assert.match(g, /# - run: pnpm -r build/);
  assert.match(g, /# - uses: astral-sh\/setup-uv@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  assert.match(g, /#   "engines": \{ "ruff": \{ "command": \["uvx", "ruff==<version>"\] \} \}\n/);
  assert.doesNotMatch(g, /uv sync/, 'no full workspace sync for ruff');
  assert.match(g, /Expected minutes:/);
});

test('P19: gate publishing is guarded by push (to the configured branch) or the test input; checks run everywhere', () => {
  const on = gate.on;
  assert.deepEqual(on.push['paths-ignore'], ['docs/**', 'openspec/**', 'ref/**', '**/*.md']);
  assert.equal(on.pull_request['paths-ignore'], undefined, 'a pull request that changes only Markdown is checked');
  assert.equal(on.workflow_dispatch.inputs.test.type, 'boolean');
  assert.equal(gate.jobs.check.if, "vars.SQ2_GATE_ENABLED == 'true'");
  assert.equal(gate.jobs.check['timeout-minutes'], 6);
  const guard = gate.jobs.publish.if;
  assert.match(guard, /vars\.SQ2_GATE_ENABLED == 'true'/);
  assert.match(guard, /\(github\.event_name == 'push' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.test\)\)/);
  assert.doesNotMatch(guard, /pull_request/, 'pull requests never publish');
  const publish = String(steps(gate.jobs.publish).find((s) => /publish-gate/.test(String(s.run))).run);
  assert.match(publish, /if \[ "\$TEST" = true \]; then\n\s+node tools\/square2\/bin\/square2\.mjs publish-gate --report square2-report\.json --branch "\$BRANCH" --test --nonce "\$RUN_ID"/);
  const check = String(steps(gate.jobs.check).find((s) => s.id === 'gate').run);
  assert.match(check, /check --format github --base "\$base" --report square2-report\.json/);
  assert.match(check, /git merge-base "\$PR_BASE" HEAD/);
  assert.doesNotMatch(text(gate.jobs.check), /\$\{\{ (?:github\.event\.(?!before|pull_request\.base\.sha)|inputs\.)/, 'no untrusted expression interpolated into run scripts');
});

test('review workflow: schedule, dispatch range, skip wiring, publish downloads the context from prepare', () => {
  assert.deepEqual(review.on.schedule, [{ cron: '0 1 * * *' }]);
  assert.deepEqual(Object.keys(review.on.workflow_dispatch.inputs), ['from', 'to']);
  assert.equal(review.jobs.prepare.outputs.skip, '${{ steps.prepare.outputs.skip }}');
  const up = steps(review.jobs.prepare).find((s) => String(s.uses).startsWith('actions/upload-artifact@'));
  assert.equal(up.with.name, 'square2-review');
  assert.deepEqual(up.with.path.trim().split('\n').map((/** @type {string} */ p) => p.trim()), ['square2-review/', 'tools/square2/'], 'the vendored runner travels with the context');
  assert.deepEqual(review.jobs.publish.needs, ['prepare', 'analyze']);
  const dl = steps(review.jobs.publish).filter((s) => String(s.uses).startsWith('actions/download-artifact@')).map((s) => s.with);
  assert.deepEqual(dl.map((w) => [w.name, w.path]), [['square2-review', 'prepared'], ['square2-analysis', 'square2-analysis']]);
  const runs = steps(review.jobs.publish).map((s) => String(s.run ?? ''));
  assert.ok(runs.some((r) => r.trim() === 'node tools/square2/bin/square2.mjs review publish --context prepared/square2-review --analysis square2-analysis'));
  assert.ok(runs.some((r) => r.trim() === 'node tools/square2/bin/square2.mjs budget'));
  assert.ok(dl.every((w) => typeof w.path === 'string' && w.path !== '.' && w.path !== ''), 'artifacts never land over the checkout: publish runs its own checkout\'s runner');
});

test('every square2 command in the templates and the hook exists in the CLI', () => {
  const usage = read(join(REPO, 'src', 'cli', 'main.mjs'));
  const sources = [read(GATE), read(REVIEW), read(join(T, '.githooks', 'pre-push'))];
  const calls = sources.flatMap((s) => [...s.matchAll(/square2\.mjs ((?:review )?[a-z-]+)/g)].map((m) => m[1]));
  assert.ok(calls.length >= 8, calls.join(', '));
  for (const c of new Set(calls)) assert.ok(new RegExp(`^  ${c}\\b`, 'm').test(usage), `square2 ${c} is a command`);
  const flags = sources.flatMap((s) => [...s.matchAll(/square2\.mjs [^\n]*/g)].flatMap((m) => [...m[0].matchAll(/ (--[a-z-]+)/g)].map((f) => f[1])));
  for (const f of new Set(flags)) assert.ok(usage.includes(`${f} `) || usage.includes(`${f}]`) || usage.includes(`${f}=`) || /--nonce/.test(f), `flag ${f}`);
  assert.match(read(join(REPO, 'src', 'cli', 'publish-cmd.mjs')), /nonce: \{ type: 'string' \}/, 'publish-gate --nonce');
});

test('consumer templates: the starter model loads, pre-push hook is executable and aborts on failure, README states advisory', () => {
  const model = readModelTexts({ policy: read(join(T, '.square2', 'policy.json')), guardrails: read(join(T, '.square2', 'guardrails.json')), review: read(join(T, '.square2', 'review.json')) });
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.guardrails, [], 'no guardrail yet');
  assert.deepEqual(reviewConfig(model.review).errors, []);
  assert.deepEqual(budgetConfig(model.review ?? {}).jobs, {}, 'one job per run by default');
  const hook = join(T, '.githooks', 'pre-push');
  assert.ok((statSync(hook).mode & 0o111) !== 0, 'executable');
  const h = read(hook);
  assert.match(h, /^#!\/bin\/sh\n/);
  assert.match(h, /while read -r local_ref local_sha remote_ref remote_sha; do/);
  assert.match(h, /node "\$tool" check --cache-report \|\| status=1/);
  assert.doesNotMatch(h, /--report/, 'the hook writes no report');
  assert.match(h, /if \[ "\$status" -ne 0 \]; then[\s\S]*exit 1/);
  const readme = read(join(T, '.square2', 'README.md'));
  for (const w of ['advisory', '--no-verify', 'Threat model']) assert.ok(readme.includes(w), w);
  assert.ok(read(join(T, '.square2', 'review-context.md')).length > 0);
});

test('square²\'s own CI: node 22, npm ci, typecheck, test, agnosticism grep from a masked secret', () => {
  const job = ci.jobs.test;
  const runs = steps(job).map((s) => String(s.run ?? '').trim());
  for (const r of ['npm ci', 'npm run typecheck', 'npm test']) assert.ok(runs.includes(r), r);
  assert.equal(steps(job).find((s) => String(s.uses).startsWith('actions/setup-node@')).with['node-version'], 22);
  const grep = steps(job).find((s) => s.name === 'agnosticism grep');
  assert.equal(grep.env.FORBIDDEN, '${{ secrets.SQ2_FORBIDDEN_PATTERN }}');
  assert.equal(grep.if, "env.HAS_FORBIDDEN_PATTERN == 'true'", 'skipped when the secret is empty (forks)');
  assert.equal(job.env.HAS_FORBIDDEN_PATTERN, "${{ secrets.SQ2_FORBIDDEN_PATTERN != '' }}");
  assert.match(grep.run, /case "\$status" in\n\s+1\)[^\n]*;;\n\s+0\)[\s\S]*exit 1[\s\S]*\*\)[\s\S]*exit 1/, '1 = clean, 0 = match fails, anything else fails');
  // the decision table itself, with a real git grep
  const sh = (/** @type {string} */ pattern) => spawnSync('bash', ['-c', `${grep.run}`], { cwd: REPO, encoding: 'utf8', env: { ...process.env, FORBIDDEN: pattern } }).status;
  assert.equal(sh('zq{3}k[0-9]{2}w'), 0, 'no match passes');
  assert.equal(sh('square'), 1, 'a match fails');
  assert.equal(sh('('), 1, 'an invalid pattern fails');
  assert.deepEqual(ci.permissions, { contents: 'read' });
});

/**
 * Every file under templates/consumer/, relative to it.
 * @param {string} dir
 * @returns {string[]}
 */
function templateFiles(dir = T) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? templateFiles(join(dir, e.name)) : [relative(T, join(dir, e.name))]));
}

/**
 * The lines of a script, with every line that ends in a backslash joined to the next.
 * @param {string} script
 * @returns {string[]}
 */
function joined(script) {
  return script.replace(/[ \t]*\\\n\s*/g, ' ').split('\n');
}

/** Words of the usage text that take a subcommand. */
const GROUPS = ['review', 'baseline', 'exceptions'];

/**
 * Every call of the tool in a template: `` `square2 <command> ``, `square2.mjs <command>`,
 * `square2.mjs" <command>`, `"$tool" <command>`, and `set -- <command>` with the options that a later
 * `set -- "$@"` adds. The call ends at a backtick, a pipe, `;`, `&` or `)`.
 * @param {string} source
 * @returns {Array<{ command: string, options: string[] }>}
 */
function toolCalls(source) {
  /** @type {Array<{ command: string, options: string[] }>} */
  const calls = [];
  /** @type {{ command: string, options: string[] } | null} */
  let pending = null;
  for (const line of joined(source)) {
    for (const m of line.matchAll(/(?:`square2|\bsquare2\.mjs"?|"\$tool"|\bset --) +("\$@"|[a-z][a-z-]*)((?: +[a-z][a-z-]*)?)([^`|;&)\n]*)/g)) {
      const words = [m[1], ...String(m[2]).trim().split(/ +/).filter((w) => w !== '')];
      const options = [...String(m[2] + m[3]).matchAll(/(?:^| )(--[a-z][a-z-]*)/g)].map((o) => String(o[1]));
      if (words[0] === '"$@"') {
        if (pending !== null) pending.options.push(...options);
        continue;
      }
      const command = GROUPS.includes(String(words[0])) && words[1] !== undefined ? `${words[0]} ${words[1]}` : String(words[0]);
      const call = { command, options };
      calls.push(call);
      if (m[0].startsWith('set --')) pending = call;
    }
  }
  return calls;
}

test('every command and option that a template or the hook calls is in the usage text', () => {
  const files = templateFiles();
  for (const f of ['.githooks/pre-push', '.github/workflows/square2-gate.yml', '.github/workflows/square2-judge.yml', '.github/workflows/square2-review.yml', '.square2/README.md']) assert.ok(files.includes(f), f);
  const global = USAGE.slice(USAGE.indexOf('Options of every command:')).split('\n\n')[0];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const f of files) {
    const calls = toolCalls(read(join(T, f)));
    if (/\.(?:yml|md)$|pre-push$/.test(f) && !f.endsWith('review-context.md')) assert.ok(calls.length > 0, `${f} calls the tool`);
    for (const { command, options } of calls) {
      const lines = USAGE.split('\n').filter((l) => l.startsWith(`  ${command} `) || l === `  ${command}`);
      assert.ok(lines.length > 0, `${f}: square2 ${command} is a command of the usage text`);
      const block = lines.join(' ');
      for (const o of options) assert.ok(block.includes(`${o} `) || block.includes(`${o}]`) || block.includes(`${o})`) || global.includes(`  ${o} `), `${f}: ${command} ${o} is in the usage text`);
      seen.add(command);
    }
  }
  for (const c of ['check', 'archive', 'judge', 'get', 'publish-gate', 'review prepare', 'review run', 'review guard-env', 'review publish', 'budget']) assert.ok(seen.has(c), `the templates call ${c}`);
  for (const f of files) assert.doesNotMatch(read(join(T, f)), /config get|check-policy|--rev\b|config\.yaml|\.square2\/rules|SQUARE2_DIR|--square2-dir/, `${f} names no form of the old version`);
});

test('the templates read the exit code of get: 0 a value, 1 not set, anything else no answer', () => {
  for (const file of [GATE, REVIEW]) {
    const runs = Object.values(parseYaml(read(file)).jobs).flatMap((job) => steps(job)).map((st) => String(st.run ?? '')).filter((r) => / get branch/.test(r));
    assert.ok(runs.length > 0, file);
    for (const r of runs) {
      assert.match(r, /set \+e\n\s*\w+="\$\(node tools\/square2\/bin\/square2\.mjs get branch\)"\n\s*code=\$\?\n\s*set -e\n\s*case "\$code" in\n\s*0\)/, file);
      assert.match(r, /\n\s*1\)/, `${file}: exit 1, not set`);
      assert.match(r, /\n\s*\*\)\n\s*echo "::error::square2 cannot tell the configured branch \(get exited \$code\)"\n\s*exit 1/, `${file}: exit 2, the tool cannot tell`);
    }
  }
  const publish = steps(gate.jobs.publish);
  const branch = publish.findIndex((st) => st.id === 'branch');
  const pub = publish.findIndex((st) => /publish-gate/.test(String(st.run)));
  assert.ok(branch >= 0 && pub > branch, 'the gate reads the configured branch before it publishes');
  assert.equal(publish[pub].if, "steps.branch.outputs.publish == 'true'");
});

test('the hook has one mode: another pushed commit gets one notice and no check (spec: Push of another commit)', () => {
  const h = read(HOOK);
  assert.doesNotMatch(h, /--rev|--base|SQUARE2_DIR/);
  const r = hookRepo(HOOK);
  const another = r.push(`refs/heads/topic ${r.parent} refs/heads/topic ${'0'.repeat(40)}\n`);
  assert.equal(another.code, 0, another.stderr);
  assert.equal(another.stdout, '');
  assert.equal(another.stderr.split('\n').filter((l) => l !== '').length, 1, another.stderr);
  assert.match(another.stderr, /^square2: refs\/heads\/topic \([0-9a-f]{12}\) is not the clean checked-out HEAD; this hook does not check it, CI does\n$/);
  assert.deepEqual(logged(r.log), [], 'no check ran');
  const deleted = r.push(`(delete) ${'0'.repeat(40)} refs/heads/old ${r.parent}\n`);
  assert.equal(deleted.code, 0);
  assert.equal(deleted.stderr, 'square2: refs/heads/old is deleted; nothing checked\n');
  assert.deepEqual(logged(r.log), []);
  writeFileSync(join(r.root, 'a.txt'), 'changed\n');
  const dirty = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`);
  assert.equal(dirty.code, 0);
  assert.equal(dirty.stderr.split('\n').filter((l) => l !== '').length, 1, dirty.stderr);
  assert.match(dirty.stderr, /is not the clean checked-out HEAD/);
  assert.deepEqual(logged(r.log), [], 'a work tree with changes is not checked');
});

test('the hook checks the pushed clean checked-out HEAD with check --cache-report, then archives its report; a failing check stops the push', () => {
  const r = hookRepo(HOOK);
  const ok = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`);
  assert.equal(ok.code, 0, ok.stderr);
  const calls = logged(r.log);
  const cache = join(r.gitDir, 'square2-reports', r.head);
  assert.deepEqual(calls.map((c) => c.args), [
    ['check', '--cache-report'],
    ['archive', '--sha', r.head, '--to', join(r.gitDir, 'square2-reports'), join(cache, `square2-${r.head}-stand-in.json`)],
  ]);
  assert.ok(calls.every((c) => c.copy === 'work tree'));
  writeFileSync(r.log, '');
  const failed = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`, { STAND_IN_EXIT: '1' });
  assert.equal(failed.code, 1, 'the push stops');
  assert.match(failed.stderr, /square2: push aborted/);
  assert.deepEqual(logged(r.log)[0]?.args, ['check', '--cache-report']);
  writeFileSync(r.log, '');
  const broken = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`, { STAND_IN_EXIT: '2' });
  assert.equal(broken.code, 1, 'no verdict stops the push too');
  assert.deepEqual(logged(r.log).map((c) => c.args), [['check', '--cache-report']], 'nothing to archive without a report');
});

test('the hook lets the push go with one notice when the tool is not in the checkout', () => {
  const r = hookRepo(HOOK);
  git(r.root, ['rm', '--quiet', '-r', 'tools']);
  git(r.root, ['commit', '--quiet', '-m', 'no tool']);
  const head = git(r.root, ['rev-parse', 'HEAD']);
  const res = r.push(`refs/heads/main ${head} refs/heads/main ${r.head}\n`);
  assert.equal(res.code, 0);
  assert.equal(res.stderr, 'square² not present in this checkout; skipping\n');
  assert.deepEqual(logged(r.log), []);
});

/** The job of the judge workflow that an event runs. */
const judgeJob = (/** @type {string} */ event) => Object.entries(judge.jobs).filter(([, job]) => String(/** @type {any} */ (job).if).trim() === `github.event_name == '${event}'`);

/**
 * The steps of a job that check out or write a tree of the head: an actions/checkout, or git
 * checkout, switch, restore, worktree, reset, read-tree or checkout-index in a script.
 * @param {any} job
 * @returns {any[]}
 */
function headCheckouts(job) {
  return steps(job).filter((st) => String(st.uses ?? '').startsWith('actions/checkout@') || /\bgit\b[^\n]*\s(?:checkout|switch|restore|worktree|reset|read-tree|checkout-index|clone)\b/.test(joined(String(st.run ?? '')).join('\n')) || /\b(?:head|merge)\b/i.test(text(st.with ?? {})));
}

test('the judge workflow: a pull_request_target job with a read-only token, no checkout of the head, and the tool of the base (spec: Head checkout)', () => {
  assert.deepEqual(judge.permissions, {});
  assert.deepEqual(Object.keys(judge.on).sort(), ['pull_request', 'pull_request_target']);
  const strong = judgeJob('pull_request_target');
  assert.equal(strong.length, 1, 'one job on pull_request_target');
  const [, job] = /** @type {[string, any]} */ (strong[0]);
  assert.deepEqual(job.permissions, { contents: 'read' }, 'a read-only token');
  assert.deepEqual(headCheckouts(job), [], 'nothing of the head is checked out');
  for (const step of [
    { uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', with: { ref: '${{ github.event.pull_request.head.sha }}' } },
    { uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', with: { ref: '${{ github.event.pull_request.head.ref }}' } },
    { name: 'x', run: 'git -C square2-objects checkout "$HEAD"\n' },
    { name: 'x', run: 'git worktree add head "$HEAD"\n' },
  ]) assert.equal(headCheckouts({ steps: [...steps(job), step] }).length, 1, `the test catches ${text(step)}`);
  const runs = steps(job).map((st) => String(st.run ?? ''));
  const extract = runs.findIndex((r) => /git -C square2-objects archive --format=tar "\$BASE" "\$VENDORED" \| tar -x -C "\$tool"/.test(r));
  const run = runs.findIndex((r) => /node "\$RUNNER_TEMP\/square2-base\/\$VENDORED\/bin\/square2\.mjs" judge --base "\$BASE" --head "\$HEAD" --report /.test(r));
  assert.ok(extract >= 0 && run > extract, 'the tool is extracted from the base before it runs');
  assert.match(runs[extract], /tool="\$RUNNER_TEMP\/square2-base"/, 'into a temporary directory outside the checkout');
  assert.ok(!runs.some((r) => /node tools\//.test(r)), 'no copy of the tool from a tree of the pull request runs');
  assert.equal(steps(job)[extract].env.BASE, '${{ github.event.pull_request.base.sha }}');
  assert.equal(steps(job)[run].env.BASE, '${{ github.event.pull_request.base.sha }}');
  assert.equal(steps(job)[run].env.HEAD, '${{ github.event.pull_request.head.sha }}');
});

test('the judge workflow has the weaker pull_request job too, and the comments say which to keep', () => {
  const weak = judgeJob('pull_request');
  assert.equal(weak.length, 1, 'one job on pull_request');
  const [name, job] = /** @type {[string, any]} */ (weak[0]);
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.deepEqual(headCheckouts(job), []);
  assert.ok(steps(job).some((st) => /archive --format=tar "\$BASE"/.test(String(st.run ?? ''))), 'it extracts the tool of the base');
  const source = read(JUDGE);
  assert.match(source, /keep ONE of the two jobs/);
  assert.match(source, new RegExp(`- \`${name}\` \\(event pull_request\\)[^]*It is weaker: GitHub takes this\\n# +workflow file from the pull request`));
  assert.match(source, /- `judge` \(event pull_request_target\): for a private repository whose default branch is the\n# +integration branch/);
});

test('both judge jobs fetch the base and the head as objects only and run the base copy of the tool: exit 0 passes, 1 and 2 fail', () => {
  for (const event of ['pull_request_target', 'pull_request']) {
    const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
    for (const [exit, code, line] of /** @type {Array<[string, number, RegExp | null]>} */ ([['0', 0, null], ['1', 1, /^::error::square2 judge: a change without an approval at the base/m], ['2', 1, /^::error::square2 judge cannot judge this pull request \(exit 2;/m]])) {
      const o = judgeOrigin();
      const values = {
        'github.server_url': `file://${o.dir}`,
        'github.repository': 'origin',
        'github.token': 'not-a-token',
        'github.event.pull_request.base.sha': o.base,
        'github.event.pull_request.head.sha': o.head,
      };
      const r = runSteps(steps(job), { cwd: o.work, values, env: { RUNNER_TEMP: o.temp, STAND_IN_LOG: o.log, STAND_IN_EXIT: exit } });
      assert.equal(r.code, code, `${event} exit ${exit}: ${r.stderr}`);
      if (line) assert.match(r.stdout, line);
      const calls = logged(o.log);
      assert.equal(calls.length, 1, r.stderr);
      assert.equal(calls[0]?.copy, 'base', 'the copy of the base runs, not the one of the head');
      assert.equal(calls[0]?.tool, join(o.temp, 'square2-base', 'tools', 'square2', 'bin', 'square2.mjs'));
      assert.deepEqual(calls[0]?.args, ['judge', '--base', o.base, '--head', o.head, '--report', join(o.temp, 'square2-judge-report.json'), '--root', 'square2-objects']);
      assert.deepEqual(readdirSync(join(o.work, 'square2-objects')), ['.git'], 'no file of either tree is checked out');
    }
  }
});

test('every uses: of the three templates is pinned to a full commit id with a version comment', () => {
  for (const file of [GATE, JUDGE, REVIEW]) {
    const uses = read(file).split('\n').filter((l) => /^\s*#?\s*-?\s*uses:/.test(l));
    assert.ok(uses.length > 0, file);
    for (const l of uses) assert.match(l, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${l.trim()}`);
    for (const l of read(file).split('\n').filter((x) => /\buses:/.test(x))) assert.match(l, /^\s*#?\s*-?\s*uses:/, `${file}: ${l.trim()}`);
  }
});

test('no text of an event goes into a script of the three templates: only shas and fixed values come through env', () => {
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['judge', judge], ['review', review]])) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const st of steps(job)) {
        if (typeof st.run === 'string') assert.doesNotMatch(st.run, /\$\{\{/, `${name}.${id}: ${st.name ?? st.run.slice(0, 40)}`);
        for (const v of Object.values(st.env ?? {})) {
          for (const m of String(v).matchAll(/github\.event\.([\w.]+)/g)) {
            assert.ok(['before', 'pull_request.base.sha', 'pull_request.head.sha', 'repository.default_branch'].includes(String(m[1])), `${name}.${id}: github.event.${m[1]}`);
          }
        }
      }
    }
  }
  for (const [id, job] of Object.entries(judge.jobs)) {
    for (const st of steps(job)) for (const v of Object.values(st.env ?? {})) assert.doesNotMatch(String(v), /github\.event\.(?!pull_request\.(?:base|head)\.sha\b)|github\.head_ref|inputs\./, `judge.${id}`);
  }
});

test('the review jobs that replay a candidate fetch the full history; the job that runs the model has no checkout', () => {
  for (const [id, job] of Object.entries(review.jobs)) {
    const checkouts = steps(job).filter((st) => String(st.uses).startsWith('actions/checkout@'));
    if (id === 'analyze') {
      assert.deepEqual(checkouts, []);
      continue;
    }
    assert.equal(checkouts.length, 1, id);
    assert.equal(checkouts[0].with['fetch-depth'], 0, `${id} fetches the full history`);
    assert.ok(steps(job).some((st) => /(?:square2\.mjs|set --) review (?:prepare|publish) /.test(String(st.run ?? ''))), id);
  }
  assert.deepEqual(Object.keys(review.jobs).sort(), ['analyze', 'prepare', 'publish']);
});

test('the starter model gives a verdict and the README speaks of the files of the new model', () => {
  const policy = JSON.parse(read(join(T, '.square2', 'policy.json')));
  assert.equal(policy.vendored_path, 'tools/square2');
  assert.deepEqual(policy.protected, ['.githooks/pre-push', '.github/workflows/square2-*.yml'], 'the hook and the workflows: every glob matches a file of a repository made as the README says');
  const review = JSON.parse(read(join(T, '.square2', 'review.json')));
  assert.deepEqual(review.budget.workflows, ['square2-gate.yml', 'square2-judge.yml', 'square2-review.yml']);
  const readme = read(join(T, '.square2', 'README.md'));
  for (const w of ['policy.json', 'guardrails.json', 'review.json', 'baseline.json', 'exceptions.json', 'approvals.json', 'square2-judge.yml', 'CONSUMER', 'JSON has no comments']) assert.ok(readme.includes(w), w);
  assert.doesNotMatch(readme, /YAML|config\.yaml|\.square2\/rules|escape record|born_from/);
  const root = join(tempDir('square2-starter-'), 'repo');
  mkdirSync(root);
  git(root, ['init', '--quiet']);
  writeFileSync(join(root, 'a.txt'), 'before square2\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'before']);
  const before = git(root, ['rev-parse', 'HEAD']);
  cpSync(T, root, { recursive: true });
  const { src, sha } = toolSource();
  const vendored = bin(['vendor', '--from', src, '--ref', sha], { cwd: root });
  assert.equal(vendored.code, 0, shown(vendored));
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'adopt']);
  const tool = (/** @type {string[]} */ args) => spawnSync(process.execPath, [join(root, 'tools', 'square2', 'bin', 'square2.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, SQUARE2_TODAY: '2026-11-30' } });
  const check = tool(['check']);
  assert.equal(check.status, 0, `${check.stdout}${check.stderr}`);
  assert.match(check.stderr, /^square2: ok \(0 guardrails, 0 findings/m);
  const branch = tool(['get', 'branch']);
  assert.deepEqual([branch.status, branch.stdout], [0, 'main\n']);
  const adoption = tool(['judge', '--base', before]);
  assert.equal(adoption.status, 0, `${adoption.stdout}${adoption.stderr}`);
  assert.match(`${adoption.stdout}${adoption.stderr}`, /\[S2-ADOPTION\]/);
});

test('both judge jobs pass an adoption with one [S2-ADOPTION] line and run no tool; a base with a model and no tool cannot be judged', () => {
  for (const event of ['pull_request_target', 'pull_request']) {
    const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
    for (const [kind, code, line] of /** @type {Array<[{ model?: boolean, tool?: boolean }, number, RegExp]>} */ ([
      [{ model: false }, 0, /^\[S2-ADOPTION\] the base has no \.square2\/policy\.json: nothing to weaken and no tool to run$/m],
      [{ tool: false }, 1, /^::error::square2 judge cannot judge this pull request: the base holds \.square2\/policy\.json but no tool at tools\/square2$/m],
    ])) {
      const o = judgeOrigin(kind);
      const values = {
        'github.server_url': `file://${o.dir}`,
        'github.repository': 'origin',
        'github.token': 'not-a-token',
        'github.event.pull_request.base.sha': o.base,
        'github.event.pull_request.head.sha': o.head,
      };
      const r = runSteps(steps(job), { cwd: o.work, values, env: { RUNNER_TEMP: o.temp, STAND_IN_LOG: o.log } });
      assert.equal(r.code, code, `${event} ${text(kind)}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, line);
      assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('[S2-ADOPTION]')).length, code === 0 ? 1 : 0);
      assert.deepEqual(logged(o.log), [], 'no tool runs, never the one of the head');
      assert.deepEqual(readdirSync(o.temp), [], 'no tool is extracted');
    }
  }
});

test('every job that runs a command of the tool which loads the model has the full history', () => {
  /** @type {string[]} */
  const found = [];
  for (const file of [GATE, JUDGE, REVIEW]) {
    for (const [id, job] of Object.entries(parseYaml(read(file)).jobs)) {
      const commands = steps(job).flatMap((st) => toolCalls(String(st.run ?? ''))).map((c) => c.command);
      if (!commands.some((c) => c !== 'review run' && c !== 'review guard-env')) continue;
      found.push(`${file.split('/').pop()}:${id}`);
      const checkouts = steps(job).filter((st) => String(st.uses ?? '').startsWith('actions/checkout@'));
      const fetches = steps(job).flatMap((st) => joined(String(st.run ?? ''))).filter((l) => /\bgit\b.*\sfetch\s/.test(l));
      assert.ok(checkouts.length + fetches.length > 0, `${id} gets its commits somehow`);
      for (const c of checkouts) assert.equal(c.with?.['fetch-depth'], 0, `${file}: ${id} checks out the full history`);
      for (const f of fetches) assert.doesNotMatch(f, /--depth|--shallow|--deepen|--filter|--unshallow/, `${file}: ${id} fetches the full history`);
    }
  }
  assert.deepEqual(found.sort(), ['square2-gate.yml:check', 'square2-gate.yml:publish', 'square2-judge.yml:judge', 'square2-judge.yml:judge-pr', 'square2-review.yml:prepare', 'square2-review.yml:publish']);
});

test('every key that the README names for policy.json, guardrails.json and review.json is a key of the schema', () => {
  const schema = JSON.parse(read(join(REPO, 'schemas', 'model.v2.json')));
  const props = { policy: schema.$defs.policy.properties, guardrails: schema.$defs.guardrail.properties, review: schema.$defs.review.properties };
  const readme = read(join(T, '.square2', 'README.md'));
  const settings = readme.slice(readme.indexOf('## Settings'));
  /** @type {Record<string, string[]>} */
  const named = { policy: [], guardrails: [], review: [] };
  /** @type {string | null} */
  let file = null;
  for (const line of settings.split('\n')) {
    const label = /^`(policy|guardrails|review)\.json`/.exec(line);
    if (label) file = String(label[1]);
    else if (/^`/.test(line)) file = null;
    const bullet = /^- ((?:`[^`]+`(?:, | and )?)+):/.exec(line);
    if (file !== null && bullet) named[file].push(...[...String(bullet[1]).matchAll(/`([^`]+)`/g)].map((m) => String(m[1])));
  }
  for (const [f, keys] of Object.entries(named)) {
    assert.ok(keys.length >= 5, `${f}.json: ${keys.join(', ')}`);
    for (const k of keys) assert.ok(Object.hasOwn(props[/** @type {'policy'} */ (f)], k), `${f}.json has no key ${k}`);
  }
  for (const k of ['law', 'note', 'state', 'proof', 'check']) assert.ok(named.guardrails.includes(k), k);
  for (const k of Object.keys(props.policy)) assert.ok(named.policy.includes(k), `policy.json key ${k} is named`);
  for (const k of [...schema.$defs.policy.required, ...schema.$defs.guardrail.required]) assert.ok(named.policy.includes(k) || named.guardrails.includes(k), `required key ${k} is named`);
  for (const k of schema.$defs.guardrail.required) assert.ok(named.guardrails.includes(k), `guardrail key ${k} is named`);
  assert.match(readme, /`vendor` itself\n {2}\(which writes a new copy and lock\), `review run` and `review guard-env` \(which work on no\n {2}repository\) do not compare\. `judge` compares the copy that runs with the lock of the base commit/);
});

test('the judge workflow: no secret, the token in the fetch step only, written nowhere and masked; the judge step sees only the two commits and the path', () => {
  for (const [id, job] of Object.entries(judge.jobs)) {
    assert.doesNotMatch(text(job), /secrets\./, `judge.${id} names no secret`);
    const holders = steps(job).filter((st) => /github\.token|GITHUB_TOKEN|ACTIONS_RUNTIME_TOKEN|GH_TOKEN/.test(text(st)));
    assert.deepEqual(holders.map((st) => st.name), ['fetch the base and the head as objects'], `judge.${id}: one step holds the token`);
    assert.deepEqual(Object.entries(holders[0].env).filter(([, v]) => /github\.token/.test(String(v))).map(([k]) => k), ['TOKEN']);
    const lines = String(holders[0].run).split('\n');
    const secretLines = lines.filter((l) => /\$\{?(?:TOKEN|auth)\b/.test(l));
    assert.ok(secretLines.length >= 2, secretLines.join('\n'));
    for (const l of secretLines) assert.doesNotMatch(l, /\bgit\b(?:\s+-C\s+\S+)?\s+config\b|>|\btee\b|credential|\.git\/|--global|--system|--local/, `judge.${id}: ${l.trim()}`);
    assert.doesNotMatch(String(holders[0].run), /\bgit\b(?:\s+-C\s+\S+)?\s+config\b|credential|persist/, `judge.${id}: no configuration of git is written`);
    const mask = lines.findIndex((l) => l.trim() === 'echo "::add-mask::$auth"');
    const built = lines.findIndex((l) => /^\s*auth="/.test(l));
    const used = lines.findIndex((l) => /GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$auth"/.test(l));
    assert.ok(built >= 0 && mask === built + 1 && used > mask, `judge.${id}: the value built from the token is masked before it is used`);
    const run = steps(job).find((st) => st.name === 'square2 judge');
    assert.deepEqual(Object.keys(run.env).sort(), ['BASE', 'HEAD', 'VENDORED'], `judge.${id}: the environment of the judge`);
    assert.equal(run.env.VENDORED, 'tools/square2');
  }
  const o = judgeOrigin();
  const token = 'not-a-token-zq3k';
  const [, job] = /** @type {[string, any]} */ (judgeJob('pull_request_target')[0]);
  const values = { 'github.server_url': `file://${o.dir}`, 'github.repository': 'origin', 'github.token': token, 'github.event.pull_request.base.sha': o.base, 'github.event.pull_request.head.sha': o.head };
  const r = runSteps(steps(job), { cwd: o.work, values, env: { RUNNER_TEMP: o.temp, STAND_IN_LOG: o.log } });
  assert.equal(r.code, 0, r.stderr);
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  assert.ok(r.stdout.split('\n').includes(`::add-mask::${b64}`), 'the value is masked');
  /** @param {string} dir @returns {string[]} */
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  for (const f of [...walk(o.work), ...walk(o.temp)]) {
    const content = readFileSync(f, 'latin1');
    assert.ok(!content.includes(token) && !content.includes(b64), `${relative(o.dir, f)} holds the token`);
  }
});

test('in both judge jobs the head commit is only fetched, tested as an object and given to judge --head', () => {
  for (const event of ['pull_request_target', 'pull_request']) {
  const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
  const uses = steps(job).flatMap((st) => joined(String(st.run ?? ''))).map((l) => l.trim()).filter((l) => /\$\{?HEAD\b/.test(l));
  assert.deepEqual(uses.sort(), [
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" git -C square2-objects fetch --quiet --no-tags "$SERVER_URL/$REPOSITORY" "$BASE" "$HEAD"',
    'git -C square2-objects cat-file -e "$HEAD^{commit}"',
    'node "$RUNNER_TEMP/square2-base/$VENDORED/bin/square2.mjs" judge --base "$BASE" --head "$HEAD" --report "$RUNNER_TEMP/square2-judge-report.json" --root square2-objects',
  ]);
  const holders = steps(job).filter((st) => /pull_request\.head\.|github\.head_ref/.test(text(st)));
  assert.deepEqual(holders.map((st) => st.name), ['fetch the base and the head as objects', 'square2 judge']);
  for (const st of holders) assert.deepEqual(Object.entries(st.env).filter(([, v]) => /head/.test(String(v))), [['HEAD', '${{ github.event.pull_request.head.sha }}']]);
  }
});

test('a step with a pipe declares shell: bash, so GitHub runs it with pipefail; the helper runs each step with the shell that GitHub uses', () => {
  let pipes = 0;
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['judge', judge], ['review', review]])) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const st of steps(job)) {
        if (typeof st.run !== 'string' || !/\|/.test(st.run.replace(/\|\|/g, ''))) continue;
        pipes++;
        assert.equal(st.shell, 'bash', `${name}.${id}: ${st.name ?? st.run.slice(0, 40)}`);
      }
    }
  }
  assert.ok(pipes >= 4, `${pipes} steps with a pipe`);
  assert.deepEqual(shellOf({}), ['-e']);
  assert.deepEqual(shellOf({ shell: 'bash' }), ['--noprofile', '--norc', '-eo', 'pipefail']);
  const t = tempDir('square2-shell-');
  assert.equal(runSteps([{ run: 'false | true\n' }], { cwd: t, values: {}, env: {} }).code, 0, 'bash -e alone lets a failed pipe go');
  assert.equal(runSteps([{ run: 'false | true\n', shell: 'bash' }], { cwd: t, values: {}, env: {} }).code, 1, 'shell: bash fails it');
});

test('get branch: every exit but 0 fails the step, and the review has no fall-back branch', () => {
  for (const file of [GATE, REVIEW]) {
    for (const r of Object.values(parseYaml(read(file)).jobs).flatMap((job) => steps(job)).map((st) => String(st.run ?? '')).filter((x) => / get branch/.test(x))) {
      const body = r.slice(r.indexOf('case "$code" in') + 'case "$code" in'.length, r.indexOf('esac'));
      const arms = body.split(';;').map((a) => a.trim()).filter((a) => a !== '');
      assert.ok(arms.length >= 2, file);
      for (const arm of arms) {
        const label = arm.slice(0, arm.indexOf(')')).trim();
        const action = arm.slice(arm.indexOf(')') + 1).trim();
        if (label === '0') assert.equal(action, '', `${file}: 0 is the value`);
        else assert.match(action, /^echo "::error::[^\n]*"\n\s*exit 1$/, `${file}: ${label} fails`);
      }
      assert.deepEqual(arms.map((a) => a.slice(0, a.indexOf(')')).trim()).filter((l) => l !== '0' && l !== '1' && l !== '*'), [], `${file}: no other label`);
    }
  }
  assert.doesNotMatch(read(REVIEW), /DEFAULT_BRANCH|default_branch/);
  for (const file of [GATE, REVIEW]) assert.doesNotMatch(read(file), /1 when it is not\s+(?:#\s+)?set/);
});

test('the hook stops with exit 1 when the top of the work tree is not known', () => {
  const r = hookRepo(HOOK);
  const stub = tempDir('square2-git-stub-');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(stub, 'git'), `#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = --show-toplevel ]; then exit 0; fi\nexec '${real}' "$@"\n`);
  chmodSync(join(stub, 'git'), 0o755);
  const res = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`, { PATH: `${stub}:${process.env.PATH}` });
  assert.equal(res.code, 1, res.stderr);
  assert.equal(res.stderr, 'square2: the top of the work tree is not known; push stopped\n');
  assert.deepEqual(logged(r.log), [], 'no check ran');
});

test('the hook removes the empty cache directory of the commit after the archive, and touches nothing else of the git directory', () => {
  const r = hookRepo(HOOK);
  const reports = join(r.gitDir, 'square2-reports');
  mkdirSync(join(reports, 'other'), { recursive: true });
  writeFileSync(join(reports, 'kept.json'), '{}\n');
  const ok = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`);
  assert.equal(ok.code, 0, ok.stderr);
  assert.ok(!existsSync(join(reports, r.head)), 'the empty directory of the commit is gone');
  assert.deepEqual(readdirSync(reports).sort(), ['kept.json', 'other']);
  const kept = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\n`, { STAND_IN_KEEP: '1' });
  assert.equal(kept.code, 0, kept.stderr);
  assert.deepEqual(readdirSync(join(reports, r.head)), [`square2-${r.head}-stand-in.json`], 'a report that archive left stays with its directory');
});

/** The values of the expressions of the judge jobs for a run against a scratch origin. */
const judgeValues = (/** @type {string} */ dir, /** @type {string} */ base, /** @type {string} */ head, token = 'not-a-token') => ({
  'github.server_url': `file://${dir}`,
  'github.repository': 'origin',
  'github.token': token,
  'github.event.pull_request.base.sha': base,
  'github.event.pull_request.head.sha': head,
});

test('both judge jobs run the real vendored tool of the base on the merge of a later head: a weaker model fails with its [S2-POLICY] line, a free change passes', () => {
  const o = vendoredOrigin({ free: 30, weaker: 120 }, T);
  for (const event of ['pull_request_target', 'pull_request']) {
    const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
    for (const [name, code, line] of /** @type {Array<[string, number, RegExp]>} */ ([
      ['free', 0, /^square2 judge: no change needs an approval$/m],
      ['weaker', 1, /^\[S2-POLICY\] policy\.max_exception_ttl_days — Instead: keep the constraint, or get an approval at the base$/m],
    ])) {
      const { work, temp } = o.fresh();
      const r = runSteps(steps(job), { cwd: work, values: judgeValues(o.dir, o.base, String(o.heads[name])), env: { RUNNER_TEMP: temp, SQUARE2_TODAY: '2026-11-30' } });
      assert.equal(r.code, code, `${event} ${name}: ${r.stdout}${r.stderr}`);
      assert.match(`${r.stdout}${r.stderr}`, line, `${event} ${name}`);
      assert.match(`${r.stdout}${r.stderr}`, new RegExp(`^square2 judge: base ${o.base.slice(0, 12)}, head ${String(o.heads[name]).slice(0, 12)}, merged tree `, 'm'));
      const report = JSON.parse(readFileSync(join(temp, 'square2-judge-report.json'), 'utf8'));
      assert.deepEqual(reportErrors(report), [], `${event} ${name}: the report matches schemas/report.v2.json`);
      assert.equal(report.command, 'judge');
      assert.equal(report.exit_code, code);
      assert.equal(report.base_sha, o.base);
      const changes = r.stdout.split('\n').filter((l) => l.startsWith('[S2-POLICY] ')).map((l) => l.slice('[S2-POLICY] '.length, l.indexOf(' — ')));
      assert.deepEqual(report.policy.changes.map((/** @type {unknown[]} */ c) => c[0]), changes, `${event} ${name}: the changes that the job printed`);
      const digest = /^policy_digest: ([0-9a-f]{64})$/m.exec(r.stdout);
      if (code === 1) {
        assert.deepEqual(report.policy.changes, [['policy.max_exception_ttl_days', 90, 120]]);
        assert.equal(report.policy.digest, digest?.[1], `${event} ${name}: the digest that the job printed`);
      } else assert.deepEqual(report.policy.changes, []);
    }
  }
});

test('no env of a workflow or of a job holds a token, a secret or the head commit; the token stays out of the files of both judge jobs', () => {
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['judge', judge], ['review', review]])) {
    assert.doesNotMatch(text(wf.env ?? {}), /token|secrets\.|GITHUB_TOKEN|GH_TOKEN|head/i, `${name}: env of the workflow`);
    for (const [id, job] of Object.entries(wf.jobs)) assert.doesNotMatch(text(/** @type {any} */ (job).env ?? {}), /token|secrets\.|GITHUB_TOKEN|GH_TOKEN|head/i, `${name}.${id}: env of the job`);
  }
  for (const event of ['pull_request_target', 'pull_request']) {
    const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
    const o = judgeOrigin();
    const token = 'not-a-token-zq3k';
    const r = runSteps(steps(job), { cwd: o.work, values: judgeValues(o.dir, o.base, o.head, token), env: { RUNNER_TEMP: o.temp, STAND_IN_LOG: o.log } });
    assert.equal(r.code, 0, r.stderr);
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
    /** @param {string} dir @returns {string[]} */
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    for (const f of [...walk(o.work), ...walk(o.temp)]) {
      const content = readFileSync(f, 'latin1');
      assert.ok(!content.includes(token) && !content.includes(b64), `${event}: ${relative(o.dir, f)} holds the token`);
    }
  }
});

test('the helper refuses a step key that it does not run as GitHub does, and no step of the judge jobs sets one', () => {
  const t = tempDir('square2-keys-');
  for (const key of ['continue-on-error', 'working-directory', 'timeout-minutes']) {
    assert.throws(() => runSteps([{ run: 'true\n', [key]: true }], { cwd: t, values: {}, env: {} }), new RegExp(`no stand-in for the step key ${key}`));
  }
  for (const [id, job] of Object.entries(judge.jobs)) {
    for (const st of steps(job)) assert.ok(!('continue-on-error' in st) && !('working-directory' in st), `judge.${id}: ${st.name ?? st.uses}`);
    assert.ok(!('continue-on-error' in /** @type {any} */ (job)), `judge.${id}`);
  }
});

test('the steps that read get branch go on only when get exits 0', () => {
  const root = join(tempDir('square2-get-'), 'repo');
  mkdirSync(root);
  git(root, ['init', '--quiet']);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'one']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  mkdirSync(join(root, 'tools', 'square2', 'bin'), { recursive: true });
  writeFileSync(join(root, 'tools', 'square2', 'bin', 'square2.mjs'), standIn('work tree'));
  const temp = tempDir('square2-get-temp-');
  const cases = /** @type {Array<[string, any]>} */ ([
    ['gate', steps(gate.jobs.publish).find((st) => st.id === 'branch')],
    ['review', steps(review.jobs.prepare).find((st) => st.id === 'branch')],
  ]);
  const values = { 'github.ref_name': 'main', "github.event_name == 'workflow_dispatch' && inputs.test": 'false' };
  for (const [name, step] of cases) {
    for (const exit of ['0', '1', '2']) {
      const r = runSteps([step], { cwd: root, values, env: { RUNNER_TEMP: temp, STAND_IN_LOG: join(temp, 'log'), STAND_IN_EXIT: exit } });
      if (exit === '0') {
        assert.equal(r.code, 0, `${name}: ${r.stdout}${r.stderr}`);
        assert.deepEqual(r.outputs.branch, name === 'gate' ? { publish: 'true' } : { branch: 'main' });
      } else {
        assert.equal(r.code, 1, `${name} exit ${exit}`);
        assert.match(r.stdout, /^::error::/m);
        assert.deepEqual(r.outputs.branch, {}, `${name} exit ${exit}: nothing goes on`);
      }
    }
  }
});

test('a base whose .square2 is no directory, or whose policy.json is no regular file, cannot be judged; a .square2 directory without policy.json is an adoption', () => {
  for (const event of ['pull_request_target', 'pull_request']) {
    const [, job] = /** @type {[string, any]} */ (judgeJob(event)[0]);
    for (const [form, code, line] of /** @type {Array<['link' | 'file' | 'no-policy' | 'policy-link', number, RegExp]>} */ ([
      ['link', 1, /^::error::square2 judge cannot judge this pull request: \.square2 of the base is no directory$/m],
      ['file', 1, /^::error::square2 judge cannot judge this pull request: \.square2 of the base is no directory$/m],
      ['policy-link', 1, /^::error::square2 judge cannot judge this pull request: \.square2\/policy\.json of the base is no regular file$/m],
      ['no-policy', 0, /^\[S2-ADOPTION\] /m],
    ])) {
      const o = judgeOrigin({ square2: form });
      const r = runSteps(steps(job), { cwd: o.work, values: judgeValues(o.dir, o.base, o.head), env: { RUNNER_TEMP: o.temp, STAND_IN_LOG: o.log } });
      assert.equal(r.code, code, `${event} ${form}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, line, `${event} ${form}`);
      if (code !== 0) assert.doesNotMatch(r.stdout, /S2-ADOPTION/);
      assert.deepEqual(logged(o.log), [], 'no tool runs');
      assert.deepEqual(readdirSync(o.temp), [], 'no tool is extracted');
    }
  }
});

test('the gate step tells a tool that is not in the checkout from an exit 1 of the tool', () => {
  const step = steps(gate.jobs.check).find((st) => st.id === 'gate');
  const values = { 'github.event_name': 'workflow_dispatch', 'github.event.before': '', 'github.event.pull_request.base.sha': '' };
  const root = tempDir('square2-gate-step-');
  const temp = tempDir('square2-gate-temp-');
  const missing = runSteps([step], { cwd: root, values, env: { RUNNER_TEMP: temp } });
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout, /^::error::square2 cannot run: the vendored tool \(tools\/square2\/bin\/square2\.mjs\) is not in this checkout$/m);
  assert.deepEqual(missing.outputs.gate, {}, 'no code: the verdict step reads 2, and nothing is published');
  mkdirSync(join(root, 'tools', 'square2', 'bin'), { recursive: true });
  writeFileSync(join(root, 'tools', 'square2', 'bin', 'square2.mjs'), standIn('work tree'));
  const found = runSteps([step], { cwd: root, values, env: { RUNNER_TEMP: temp, STAND_IN_LOG: join(temp, 'log'), STAND_IN_EXIT: '1' } });
  assert.equal(found.code, 0);
  assert.deepEqual(found.outputs.gate, { code: '1' }, 'an exit 1 of the tool is findings');
  for (const file of [GATE, REVIEW]) assert.match(read(file), /^# CONSUMER: tools\/square2 in the steps below is the vendored_path of \.square2\/policy\.json\.$/m);
});

/**
 * The files of the section "A first guardrail" of the README: each is a line "`<path>`..." that
 * ends in a colon, a blank line and a fenced block.
 * @param {string} readme
 * @returns {Array<[string, string]>}
 */
function exampleFiles(readme) {
  const section = readme.slice(readme.indexOf('## A first guardrail'));
  return [...section.matchAll(/^`([^`\s]+)`[^\n]*:\n\n```[a-z]*\n([\s\S]*?)```\n/gm)].map((m) => [String(m[1]), String(m[2])]);
}

/**
 * A repository made as the README says: every template copied, the tool of this work tree vendored,
 * one commit. `tool` runs the vendored copy in it.
 */
function readmeRepo(today = '2026-11-30') {
  const root = join(tempDir('square2-readme-repo-'), 'repo');
  mkdirSync(root);
  git(root, ['init', '--quiet']);
  cpSync(T, root, { recursive: true });
  const { src, sha } = toolSource();
  const vendored = bin(['vendor', '--from', src, '--ref', sha], { cwd: root });
  if (vendored.code !== 0) throw new Error(shown(vendored));
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'adopt']);
  const tool = (/** @type {string[]} */ args) => spawnSync(process.execPath, [join(root, 'tools', 'square2', 'bin', 'square2.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, SQUARE2_TODAY: today } });
  return { root, base: git(root, ['rev-parse', 'HEAD']), tool };
}

test('the worked example of the README, built from its text on the starter repository, plans the guardrail, is free for the judge, and finds a file that breaks the law', () => {
  const readme = read(join(T, '.square2', 'README.md'));
  const files = exampleFiles(readme);
  assert.deepEqual(files.map(([p]) => p), ['.square2/decisions.md', '.square2/guardrails.json', '.square2/fixtures/APP-NO-CONSOLE/bad/src/app.js', '.square2/fixtures/APP-NO-CONSOLE/good/src/app.js']);
  const { root, base, tool } = readmeRepo();
  for (const [path, body] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  const untracked = tool(['check']);
  assert.equal(untracked.status, 2, `${untracked.stdout}${untracked.stderr}`);
  assert.match(untracked.stdout, /^\[S2-MODEL\] [^\n]*decision proof \.square2\/decisions\.md#no-console [^\n]*is not tracked/m);
  assert.match(readme, /Add the four files to git with `git add` before the check: the file of a decision must be tracked,\nand an untracked one is `\[S2-MODEL\] \.\.\. is not tracked`\./);
  git(root, ['add', '-A']);
  const id = JSON.parse(String(files.find(([p]) => p === '.square2/guardrails.json')?.[1])).guardrails[0].id;
  const report = join(dirname(root), 'report.json');
  const ok = tool(['check', '--report', report]);
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')).plan.guardrails, [id]);
  git(root, ['commit', '--quiet', '-m', 'a first guardrail']);
  const judged = tool(['judge', '--base', base]);
  assert.equal(judged.status, 0, `${judged.stdout}${judged.stderr}`);
  assert.doesNotMatch(`${judged.stdout}${judged.stderr}`, /\[S2-POLICY\]/);
  assert.match(judged.stderr, /^square2 judge: no change needs an approval$/m);
  const broken = /such as `([^`]+)` with the line below, fails the check with\n`([^`]+)`:\n\n```[a-z]*\n([\s\S]*?)```/.exec(readme);
  assert.ok(broken, 'the README names a file that breaks the law');
  mkdirSync(dirname(join(root, String(broken[1]))), { recursive: true });
  writeFileSync(join(root, String(broken[1])), String(broken[3]));
  const fails = tool(['check']);
  assert.equal(fails.status, 1, `${fails.stdout}${fails.stderr}`);
  assert.ok(fails.stdout.split('\n').includes(String(broken[2])), fails.stdout);
});

test('the README gives the order of adoption for each judge job, says where the hook archives and that it may be emptied, and names every file that holds the vendored path', () => {
  const readme = read(join(T, '.square2', 'README.md'));
  assert.match(readme, /- `judge` \(event `pull_request_target`\): GitHub takes the workflow file from the default branch, so\n {2}the job runs only on pull requests opened after `square2-judge\.yml` is on the integration branch\.\n {2}Land `square2-judge\.yml` first, in a pull request of its own/);
  assert.match(readme, /- `judge-pr` \(event `pull_request`\): the job runs on the adoption pull request itself, prints\n {2}`\[S2-ADOPTION\]` and passes\./);
  assert.match(readme, /Make the job a required check only after it has reported on a pull request/);
  assert.match(readme, /`square2-reports\/` of the common git directory \(usually `\.git\/square2-reports\/`\)\. The archive grows\nby one file for every checked push, also when the same commit is pushed again\./);
  assert.match(readme, /it may be emptied at any time/);
  assert.match(readme, /in `policy\.json`, in the hook and in all three workflows/);
  const header = read(JUDGE).split('\nname:')[0];
  assert.match(header, /The job `judge`\n# runs only on pull requests opened after this file is on the default branch: land this file first,\n# in a pull request of its own \(the job does not run on it\), then the adoption, on which it prints\n# \[S2-ADOPTION\]\. The job `judge-pr` runs on the adoption pull request itself\./);
});

test('on a repository made as the README says, a changed square2 workflow or hook needs an approval of the judge', () => {
  for (const path of ['.github/workflows/square2-gate.yml', '.github/workflows/square2-judge.yml', '.github/workflows/square2-review.yml', '.githooks/pre-push']) {
    const { root, base, tool } = readmeRepo();
    writeFileSync(join(root, path), `${readFileSync(join(root, path), 'utf8')}# changed\n`);
    git(root, ['commit', '--quiet', '-am', `change ${path}`]);
    const judged = tool(['judge', '--base', base]);
    assert.equal(judged.status, 1, `${path}: ${judged.stdout}${judged.stderr}`);
    assert.ok(judged.stdout.split('\n').includes(`[S2-POLICY] file ${path} — Instead: keep the constraint, or get an approval at the base`), judged.stdout);
    assert.match(judged.stdout, /^policy_digest: [0-9a-f]{64}$/m);
  }
});

/**
 * One way of the section "Getting an approval" of the README: its JSON blocks (in order, without
 * the indentation of the list) and the patterns of the lines that its text blocks say the judge
 * prints, with `<digest>` captured and `<fingerprint>` any fingerprint.
 * @param {string} title
 */
function approvalWay(title) {
  const readme = read(join(T, '.square2', 'README.md'));
  const start = readme.indexOf(`### ${title}\n`);
  assert.ok(start >= 0, title);
  const rest = readme.slice(start + 4);
  const section = rest.slice(0, rest.search(/^#{2,3} /m));
  const blocks = (/** @type {string} */ lang) => [...section.matchAll(new RegExp(`^( *)\`\`\`${lang}\\n([\\s\\S]*?)^ *\`\`\`$`, 'gm'))].map((m) => String(m[2]).split('\n').map((l) => l.slice(String(m[1]).length)).join('\n'));
  const json = blocks('json');
  const printed = blocks('text').map((t) => new RegExp(t.trim().split('\n').map((l) => `^${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('<digest>', '([0-9a-f]{64})').replace('<fingerprint>', '[0-9a-f]{64}')}$`).join('\\n'), 'm'));
  const approval = /prints\s+`(policy_approval: [^`]+)`/.exec(section);
  assert.ok(approval, `${title}: the line of the approval`);
  return { section, json, printed, approval: String(approval[1]) };
}

/**
 * A repository made as the README says, with the worked example on its integration branch `main`,
 * and the moves of the ways: an approver lands a file on `main` in a pull request of its own, the
 * author updates a branch with `main`, and the judge job judges a branch against a base commit.
 */
function approvalRepo() {
  const repo = readmeRepo('2026-12-01');
  const readme = read(join(T, '.square2', 'README.md'));
  for (const [path, body] of exampleFiles(readme)) {
    mkdirSync(dirname(join(repo.root, path)), { recursive: true });
    writeFileSync(join(repo.root, path), body);
  }
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '--quiet', '-m', 'a first guardrail']);
  const g = (/** @type {string[]} */ args) => git(repo.root, args);
  const main = () => g(['rev-parse', 'main']);
  const write = (/** @type {string} */ path, /** @type {string} */ body) => {
    mkdirSync(dirname(join(repo.root, path)), { recursive: true });
    writeFileSync(join(repo.root, path), body);
    g(['add', '--', path]);
  };
  /** @param {string} path @param {string} body */
  const land = (path, body) => {
    const name = `approve-${g(['rev-list', '--count', 'HEAD'])}-${Math.random().toString(16).slice(2, 8)}`;
    g(['checkout', '--quiet', '-b', name, 'main']);
    write(path, body);
    g(['commit', '--quiet', '-m', `approve ${path}`]);
    const judged = repo.tool(['judge', '--base', main()]);
    assert.equal(judged.status, 0, `the approver's pull request passes the judge: ${judged.stdout}${judged.stderr}`);
    const checked = repo.tool(['check']);
    assert.equal(checked.status, 0, `${checked.stdout}${checked.stderr}`);
    g(['checkout', '--quiet', 'main']);
    g(['merge', '--quiet', '--no-ff', '-m', `merge ${name}`, name]);
  };
  const branch = (/** @type {string} */ name) => g(['checkout', '--quiet', '-b', name, 'main']);
  const update = (/** @type {string} */ name) => {
    g(['checkout', '--quiet', name]);
    g(['merge', '--quiet', '--no-edit', 'main']);
  };
  const judgeAt = (/** @type {string} */ base) => {
    const r = repo.tool(['judge', '--base', base]);
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
  };
  return { ...repo, g, main, write, land, branch, update, judgeAt };
}

test('getting an approval, as the README writes it: a weaker guardrail', () => {
  const way = approvalWay('A weaker guardrail');
  const r = approvalRepo();
  const edit = /changes `([^`]+)` to `([^`]+)` in `([^`]+)`/.exec(way.section);
  assert.ok(edit);
  r.branch('weaken');
  const file = String(edit[3]);
  const before = readFileSync(join(r.root, file), 'utf8');
  assert.ok(before.includes(String(edit[1])));
  r.write(file, before.replace(String(edit[1]), String(edit[2])));
  r.g(['commit', '--quiet', '-m', 'weaken']);
  const oldBase = r.main();
  const first = r.judgeAt(oldBase);
  assert.equal(first.status, 1, first.out);
  const printed = way.printed[0]?.exec(first.stdout);
  assert.ok(printed, first.out);
  const digest = String(printed[1]);
  r.g(['checkout', '--quiet', 'main']);
  r.land('.square2/approvals.json', String(way.json[0]).replace('<digest>', digest));
  r.g(['checkout', '--quiet', 'weaken']);
  assert.equal(r.judgeAt(oldBase).status, 1, 'the job of the old base stays red');
  r.update('weaken');
  const after = r.judgeAt(r.main());
  assert.equal(after.status, 0, after.out);
  assert.ok(after.stdout.split('\n').includes(way.approval), after.out);
});

test('getting an approval, as the README writes it: a grown baseline', () => {
  const way = approvalWay('A grown baseline');
  const r = approvalRepo();
  const finding = /holds a finding: `([^`]+)` with the line `([^`]+)`/.exec(way.section);
  const command = /`node tools\/square2\/bin\/square2\.mjs (baseline grow --approval [^`]+)`/.exec(way.section);
  assert.ok(finding && command);
  r.branch('legacy');
  r.write(String(finding[1]), `${finding[2]}\n`);
  r.g(['commit', '--quiet', '-m', 'legacy']);
  r.g(['checkout', '--quiet', 'main']);
  r.land('.square2/approvals.json', String(way.json[0]));
  r.update('legacy');
  const grown = r.tool(String(command[1]).split(' '));
  assert.equal(grown.status, 0, `${grown.stdout}${grown.stderr}`);
  r.g(['add', '--', '.square2/baseline.json']);
  r.g(['commit', '--quiet', '-m', 'baseline']);
  const oldBase = r.main();
  const first = r.judgeAt(oldBase);
  assert.equal(first.status, 1, first.out);
  const printed = way.printed[0]?.exec(first.stdout);
  assert.ok(printed, first.out);
  r.g(['checkout', '--quiet', 'main']);
  r.land('.square2/approvals.json', String(way.json[1]).replace('<digest>', String(printed[1])));
  r.g(['checkout', '--quiet', 'legacy']);
  assert.equal(r.judgeAt(oldBase).status, 1, 'the job of the old base stays red');
  r.update('legacy');
  const after = r.judgeAt(r.main());
  assert.equal(after.status, 0, after.out);
  assert.ok(after.stdout.split('\n').includes(way.approval), after.out);
});

test('getting an approval, as the README writes it: a new exception', () => {
  const way = approvalWay('A new exception');
  const r = approvalRepo();
  const covered = /adds `([^`]+)` with the line `([^`]+)` and this\s+`([^`]+)`/.exec(way.section);
  assert.ok(covered);
  r.branch('debug');
  r.write(String(covered[1]), `${covered[2]}\n`);
  r.write(String(covered[3]), String(way.json[0]));
  r.g(['commit', '--quiet', '-m', 'debug']);
  const checked = r.tool(['check']);
  assert.equal(checked.status, 0, `the finding is excepted: ${checked.stdout}${checked.stderr}`);
  const oldBase = r.main();
  const first = r.judgeAt(oldBase);
  assert.equal(first.status, 1, first.out);
  const printed = way.printed[0]?.exec(first.stdout);
  assert.ok(printed, first.out);
  r.g(['checkout', '--quiet', 'main']);
  r.land('.square2/approvals.json', String(way.json[1]).replace('<digest>', String(printed[1])));
  r.g(['checkout', '--quiet', 'debug']);
  assert.equal(r.judgeAt(oldBase).status, 1, 'the job of the old base stays red');
  r.update('debug');
  const after = r.judgeAt(r.main());
  assert.equal(after.status, 0, after.out);
  assert.ok(after.stdout.split('\n').includes(way.approval), after.out);
});

test('the helpers join continuation lines: an option on a continued line of a call, and a checkout of the head on a continued git line', () => {
  assert.deepEqual(toolCalls('node tools/square2/bin/square2.mjs check \\\n  --no-such-option\n'), [{ command: 'check', options: ['--no-such-option'] }]);
  assert.equal(headCheckouts({ steps: [{ name: 'x', run: 'git -C square2-objects \\\n  checkout "$HEAD"\n' }] }).length, 1);
  for (const [name, wf] of /** @type {[string, any][]} */ ([['gate', gate], ['judge', judge], ['review', review]])) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const st of steps(job)) {
        const usage = USAGE;
        for (const c of toolCalls(String(st.run ?? ''))) {
          const block = usage.split('\n').filter((l) => l.startsWith(`  ${c.command} `) || l === `  ${c.command}`).join(' ');
          for (const o of c.options) assert.ok(block.includes(`${o} `) || block.includes(`${o}]`) || block.includes(`${o})`) || usage.includes(`  ${o} `), `${name}.${id}: ${c.command} ${o}`);
        }
      }
    }
  }
});

test('one push of one clean HEAD to two refs checks once and archives once', () => {
  const r = hookRepo(HOOK);
  const res = r.push(`refs/heads/main ${r.head} refs/heads/main ${r.parent}\nrefs/heads/main ${r.head} refs/heads/release ${'0'.repeat(40)}\n`);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(logged(r.log).map((c) => c.args[0]), ['check', 'archive']);
  assert.equal(res.stderr.split('\n').filter((l) => l.startsWith('square2: checking ')).length, 1, res.stderr);
});

test('the keys that the README names for an approval entry and for an exception are keys of their schemas, and every required key is named', () => {
  const readme = read(join(T, '.square2', 'README.md'));
  for (const [file, schemaFile, list] of [['approvals.json', 'approvals.v2.json', 'approvals'], ['exceptions.json', 'exceptions.v2.json', 'exceptions']]) {
    const item = JSON.parse(read(join(REPO, 'schemas', schemaFile))).properties[list].items;
    const start = readme.indexOf(`\`.square2/${file}\` holds`);
    assert.ok(start >= 0, file);
    /** @type {string[]} */
    const named = [];
    for (const line of readme.slice(start).split('\n').slice(1)) {
      if (/^`/.test(line) || /^#/.test(line)) break;
      const bullet = /^- ((?:`[^`]+`(?:, | and )?)+):/.exec(line);
      if (bullet) named.push(...[...String(bullet[1]).matchAll(/`([^`]+)`/g)].map((m) => String(m[1])));
    }
    assert.ok(named.length >= 5, `${file}: ${named.join(', ')}`);
    for (const k of named) assert.ok(Object.hasOwn(item.properties, k), `${file} has no key ${k}`);
    for (const k of item.required) assert.ok(named.includes(k), `${file}: required key ${k} is named`);
  }
});

test('the steps that read get branch tell a tool that is not in the checkout from an answer of the tool', () => {
  const root = tempDir('square2-get-missing-');
  const temp = tempDir('square2-get-missing-temp-');
  const values = { 'github.ref_name': 'main', "github.event_name == 'workflow_dispatch' && inputs.test": 'false' };
  for (const [name, step] of /** @type {Array<[string, any]>} */ ([
    ['gate', steps(gate.jobs.publish).find((st) => st.id === 'branch')],
    ['review', steps(review.jobs.prepare).find((st) => st.id === 'branch')],
  ])) {
    const r = runSteps([step], { cwd: root, values, env: { RUNNER_TEMP: temp } });
    assert.equal(r.code, 1, name);
    assert.match(r.stdout, /^::error::square2 cannot run: the vendored tool \(tools\/square2\/bin\/square2\.mjs\) is not in this checkout$/m, name);
    assert.doesNotMatch(r.stdout, /printed no branch/, name);
    assert.deepEqual(r.outputs.branch, {}, name);
  }
});

test('the README says what the judge does not guard, and the canonical form of every JSON file under .square2', () => {
  const readme = read(join(T, '.square2', 'README.md'));
  const limits = readme.slice(readme.indexOf('## What the judge does not guard'), readme.indexOf('## Changing guardrails'));
  assert.match(limits, /Whoever can merge into the integration branch can admit a weaker model in two pull\n {2}requests\. The `approver` of an entry is a name in the file, checked against `approvers`; it is no\n {2}proof of who wrote the entry\./);
  assert.match(limits, /Guard `\.square2\/` with a review rule of the host: an owners file/);
  assert.match(limits, /a pull request that removes an\n {2}anchor line or changes a fixture passes the judge/);
  assert.match(limits, /Make `check` \(the job `check` of `square2-gate\.yml`\) a required check of every\n {2}pull request beside the judge/);
  assert.match(readme, /Every JSON file under `\.square2\/` \(`policy\.json`, `guardrails\.json`, `review\.json`,\n`approvals\.json`, `exceptions\.json`, `baseline\.json`\) is in canonical form/);
  assert.match(readme, /The lists `guardrails`, `approvals` and\n`exceptions` are sorted by `id`, and the list `entries` of `baseline\.json` by `fingerprint`\./);
  assert.match(readme, /A new entry, or a higher count, is a change that needs an approval/);
  assert.match(readme, /A new exception is a\nchange that needs an approval/);
  assert.match(readme, /only after the branch of the pull request is updated: the job\njudges the base commit of its event/);
});
