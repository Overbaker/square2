import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializeReport } from '../src/core/report.mjs';
import { gitEnv } from '../src/git/exec.mjs';
import { cleanupTemps, copyMiniRepo, REPO, runMain } from './cli-helpers.mjs';

after(cleanupTemps);

const GOLDEN = join(REPO, 'test', 'fixtures', 'golden-0.1.2');
const RECORD = process.env.SQUARE2_RECORD_GOLDEN === '1';
const RECORD_COMMAND = 'SQUARE2_RECORD_GOLDEN=1 node --test test/v01-invariance.test.mjs';
const REAL_RULES = 'S2-SUPPRESS-*,S2-ROUTE-*';
const EMPTY_BASELINE = '{"schema_version": 1, "entries": []}\n';
const INVALID_RULE = 'rules:\n  - id: S2-INVALID-RULE\n    engine: pattern\n';

const GUARDED_PATHS = ['src', 'bin', 'schemas', 'prompts', 'test/fixtures/mini-repo', 'test/engine-fakes.mjs', 'test/cli-helpers.mjs'];

/** @type {string | null | undefined} */
let recordBlocker;

/** @returns {string | null} */
function findRecordBlocker() {
  const diff = spawnSync('git', ['diff', '--quiet', 'v0.1.2', '--', ...GUARDED_PATHS], { cwd: REPO, encoding: 'utf8', env: gitEnv() });
  if (diff.status !== 0 && diff.status !== 1) {
    return `git diff against v0.1.2 failed (exit ${diff.status}): ${(diff.stderr ?? diff.error?.message ?? '').trim()}\nfetch the tag v0.1.2 (git fetch origin tag v0.1.2) and record again`;
  }
  const others = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '--', ...GUARDED_PATHS], { cwd: REPO, encoding: 'utf8', env: gitEnv() });
  if (others.status !== 0) {
    return `git ls-files failed (exit ${others.status}): ${(others.stderr ?? others.error?.message ?? '').trim()}`;
  }
  const untracked = others.stdout.split('\n').filter((l) => l !== '');
  if (diff.status === 1 || untracked.length > 0) {
    const names = untracked.length > 0 ? `; untracked files: ${untracked.join(', ')}` : '';
    return `record mode needs the v0.1.2 sources and test inputs: ${GUARDED_PATHS.join(', ')} must equal the tag v0.1.2${names}`;
  }
  return null;
}

function assertRecordSources() {
  if (recordBlocker === undefined) recordBlocker = findRecordBlocker();
  if (recordBlocker !== null) assert.fail(recordBlocker);
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(/** @type {Record<string, unknown>} */ (value)[k]);
    return out;
  }
  return value;
}

/**
 * @param {string} raw
 * @returns {Record<string, unknown>}
 */
function normalizedReport(raw) {
  const doc = JSON.parse(raw);
  assert.equal(raw, serializeReport(JSON.parse(raw)), 'report bytes on disk are not canonical');
  assert.equal(typeof doc.runner_version, 'string', 'runner_version is not a string');
  assert.notEqual(doc.runner_version, '', 'runner_version is empty');
  assert.equal(typeof doc.head_sha, 'string', 'head_sha is not a string');
  assert.match(doc.head_sha, /^[0-9a-f]{40}$/, 'head_sha is not a full commit id');
  const ev = doc.engine_versions;
  assert.ok(ev !== null && typeof ev === 'object' && !Array.isArray(ev) && Object.getPrototypeOf(ev) === Object.prototype, 'engine_versions is not a plain object');
  for (const [k, v] of Object.entries(ev)) {
    assert.ok(typeof v === 'string' && v !== '', `engine_versions.${k} is not a non-empty string`);
  }
  delete doc.runner_version;
  delete doc.head_sha;
  for (const k of Object.keys(ev)) ev[k] = '';
  return /** @type {Record<string, unknown>} */ (sortKeys(doc));
}

/**
 * @param {string} name
 * @returns {string}
 */
function readGolden(name) {
  const file = join(GOLDEN, name);
  if (!existsSync(file)) assert.fail(`missing golden file ${file}; record it with: ${RECORD_COMMAND}`);
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

/**
 * @param {string} name
 * @param {string} text
 */
function writeGolden(name, text) {
  mkdirSync(GOLDEN, { recursive: true });
  writeFileSync(join(GOLDEN, name), text);
}

/**
 * @param {string} prefix
 * @param {string[]} args
 * @param {{ report?: 'golden' | 'absent', prepare?: (dir: string) => void }} [opts]
 */
async function checkAgainstGolden(prefix, args, opts = {}) {
  if (RECORD) assertRecordSources();
  const dir = copyMiniRepo();
  opts.prepare?.(dir);
  const reportFile = join(dir, 'out', 'r.json');
  const res = await runMain(opts.report ? [...args, '--report', reportFile] : args, { cwd: dir });
  const exit = `${res.code}\n`;
  if (RECORD) {
    writeGolden(`${prefix}.stdout.txt`, res.stdout);
    writeGolden(`${prefix}.stderr.txt`, res.stderr);
    writeGolden(`${prefix}.exit.txt`, exit);
  } else {
    assert.equal(res.stdout, readGolden(`${prefix}.stdout.txt`), `${prefix}: standard output changed`);
    assert.equal(res.stderr, readGolden(`${prefix}.stderr.txt`), `${prefix}: standard error changed`);
    assert.equal(exit, readGolden(`${prefix}.exit.txt`), `${prefix}: exit code changed`);
  }
  if (opts.report === 'absent') {
    assert.ok(!existsSync(reportFile), `${prefix}: a report file was written`);
    return;
  }
  if (opts.report !== 'golden') return;
  if (!existsSync(reportFile)) {
    assert.fail(`${prefix}: no report was written (exit ${res.code})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  const report = `${JSON.stringify(normalizedReport(readFileSync(reportFile, 'utf8')), null, 2)}\n`;
  if (RECORD) {
    writeGolden(`${prefix}.report.json`, report);
    return;
  }
  assert.deepEqual(JSON.parse(report), JSON.parse(readGolden(`${prefix}.report.json`)), `${prefix}: report changed`);
}

test('v0.1.2 invariance: check --report', async () => {
  await checkAgainstGolden('check', ['check'], { report: 'golden' });
});

test('v0.1.2 invariance: check --only S2-SUPPRESS-*,S2-ROUTE-* --report', async () => {
  await checkAgainstGolden('check-only', ['check', '--only', REAL_RULES], { report: 'golden' });
});

test('v0.1.2 invariance: check --report with an empty baseline reports new violations', async () => {
  await checkAgainstGolden('check-new', ['check'], {
    report: 'golden',
    prepare: (dir) => writeFileSync(join(dir, '.square2', 'baseline.json'), EMPTY_BASELINE),
  });
});

test('v0.1.2 invariance: check --report with an invalid catalogue rule', async () => {
  await checkAgainstGolden('check-invalid', ['check'], {
    report: 'absent',
    prepare: (dir) => {
      mkdirSync(join(dir, '.square2', 'rules'), { recursive: true });
      writeFileSync(join(dir, '.square2', 'rules', 'zz-invalid.yaml'), INVALID_RULE);
    },
  });
});

test('v0.1.2 invariance: selftest', async () => {
  await checkAgainstGolden('selftest', ['selftest']);
});

test('v0.1.2 invariance: baseline show', async () => {
  await checkAgainstGolden('baseline-show', ['baseline', 'show']);
});
