import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decision, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { RUFF_FILES, ruffGuardrail } from '../support/ruff-stand-in.mjs';

after(cleanup);

test('the engine versions of the report hold no path of the checkout; the texts of a finding are kept as its check gave them', async () => {
  const id = 'S2-CMD-PATH';
  const print = 'const p = require("node:path"); const r = process.env.SQUARE2_ROOT; if (require("node:fs").existsSync(p.join(r, "src/bad.ts"))) console.log(JSON.stringify({ path: p.join(r, "src/bad.ts"), subject: "in " + r }))';
  const command = { ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', print] } }, scope: ['src/**'], instead: 'fix it' };
  const repo = pipelineRepo({
    guardrails: [command, ruffGuardrail()],
    edit: (m) => {
      m.architecture = null;
      m.policy.engines = { ruff: { command: ['node', 'tools/ruff.mjs'] } };
    },
    files: { ...RUFF_FILES, 'src/bad.ts': 'export {};\n', [`.square2/fixtures/${id}/bad/src/bad.ts`]: 'export {};\n', [`.square2/fixtures/${id}/good/src/a.ts`]: 'export {};\n' },
  });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, r.stdout.join('\n'));
  const report = JSON.parse(r.text);
  assert.equal(report.engine_versions.ruff, 'ruff 0.6.0 (./.venv/bin/ruff)');
  assert.equal(report.findings[0].subject, `in ${repo.root}`, 'the subject of a finding is kept as it is');
  assert.equal(report.findings[0].message, `in ${repo.root}`, 'the message of a finding is kept as it is');
  assert.deepEqual(report.diagnostics, []);
});

test('a diagnostic of check that quotes the root, and its fix, are shown with .', async () => {
  const id = 'S2-CMD-ABS';
  const repo = pipelineRepo({ guardrails: [], edit: (m) => { m.architecture = null; } });
  repo.write('guardrails', { schema_version: 2, guardrails: [{ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: [`${repo.root}/tools/missing.mjs`] } }, scope: ['src/**'], instead: 'fix it' }] });
  repo.put(`.square2/fixtures/${id}/bad/src/a.ts`, 'export {};\n');
  repo.put(`.square2/fixtures/${id}/good/src/a.ts`, 'export {};\n');
  repo.commit('a command named by its absolute path');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, r.stdout.join('\n'));
  assert.deepEqual(r.stdout, [`[S2-ENGINE-MISSING] cannot run the command of guardrail ${id} (./tools/missing.mjs): not found — Instead: install ./tools/missing.mjs or fix check.options.argv of guardrail ${id} in .square2/guardrails.json`]);
  assert.ok(!r.text.includes(repo.root));
});

test('the fix of a finding that quotes the root is kept as the guardrail writes it', async () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  repo.write('guardrails', { schema_version: 2, guardrails: [{ ...engineGuardrail(), instead: `read ${repo.root}/docs/ports.md` }] });
  repo.put('src/v.ts', "import x from 'vendor';\n");
  repo.commit('a violation and a fix text with the root');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, r.stdout.join('\n'));
  assert.deepEqual(r.stdout, [`[S2-NO-VENDOR] src/v.ts:1 matches from 'vendor' — Instead: read ${repo.root}/docs/ports.md`]);
  assert.equal(JSON.parse(r.text).findings[0].instead, `read ${repo.root}/docs/ports.md`);
});

test('a source file that holds the absolute path of the checkout as text: the finding shows it unchanged', async () => {
  const id = 'S2-NO-ROOT-TEXT';
  const repo = pipelineRepo({ guardrails: [], edit: (m) => { m.architecture = null; } });
  repo.write('guardrails', { schema_version: 2, guardrails: [{ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'pattern', options: { pattern: 'ROOT=[^"]+' } }, scope: ['src/**'], instead: 'fix it' }] });
  repo.put(`.square2/fixtures/${id}/bad/src/a.ts`, 'const r = "ROOT=/x";\n');
  repo.put(`.square2/fixtures/${id}/good/src/a.ts`, 'export {};\n');
  repo.put('src/where.ts', `export const where = "ROOT=${repo.root}";\n`);
  repo.commit('a file that names the checkout');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, r.stdout.join('\n'));
  assert.deepEqual(r.stdout, [`[${id}] src/where.ts:1 matches ROOT=${repo.root} — Instead: fix it`]);
  const finding = JSON.parse(r.text).findings[0];
  assert.equal(finding.subject, `ROOT=${repo.root}`);
  assert.equal(finding.message, `matches ROOT=${repo.root}`);
});

test('a diagnostic that quotes a path under the temporary directory, which is no root of the run, keeps the path', async () => {
  const id = 'S2-CMD-ELSEWHERE';
  const elsewhere = join(tempDir('square2-elsewhere-'), 'missing-tool');
  const repo = pipelineRepo({ guardrails: [], edit: (m) => { m.architecture = null; } });
  repo.write('guardrails', { schema_version: 2, guardrails: [{ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: [elsewhere] } }, scope: ['src/**'], instead: 'fix it' }] });
  repo.put(`.square2/fixtures/${id}/bad/src/a.ts`, 'export {};\n');
  repo.put(`.square2/fixtures/${id}/good/src/a.ts`, 'export {};\n');
  repo.commit('a command outside the checkout');
  assert.ok(elsewhere.startsWith(realpathSync(tmpdir())) || elsewhere.startsWith(tmpdir()));
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, r.stdout.join('\n'));
  assert.deepEqual(r.stdout, [`[S2-ENGINE-MISSING] cannot run the command of guardrail ${id} (${elsewhere}): not found — Instead: install ${elsewhere} or fix check.options.argv of guardrail ${id} in .square2/guardrails.json`]);
  assert.deepEqual(JSON.parse(r.text).diagnostics, r.stdout);
});
