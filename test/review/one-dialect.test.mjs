import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reviewConfig } from '../../src/review/prepare.mjs';
import { extractTar } from '../../src/review/run.mjs';
import { cleanup, git, reviewCli, reviewPolicy, reviewRepo, reviewSettings, shown, tempDir, writeModelFile } from '../support/review-repo.mjs';

after(cleanup);

const HIDDEN = ['GENERATED-BRACE-MARKER', 'LOG-CLASS-MARKER', 'RENAMED-AWAY-MARKER'];

/**
 * @param {string} dir
 * @returns {string[]} every file below the directory, with its path
 */
function filesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

/**
 * @param {string} name
 * @returns {string} many lines of reviewed code
 */
function big(name) {
  return Array.from({ length: 400 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
}

/**
 * A repository whose range changes files that a brace glob of policy.generated and a repeated
 * class of review.exclude match, and renames an excluded file to a reviewed one.
 * @param {Record<string, any>} [review]
 */
function dialectRepo(review = {}) {
  const repo = reviewRepo({
    policy: reviewPolicy({ generated: ['src/**/*.{gen,pb}.ts'] }),
    review: reviewSettings({ exclude: ['logs/[0-9]+.log'], ...review }),
    files: { 'src/keep.ts': 'export const keep = 1;\n', 'logs/7.log': `${HIDDEN[2]} one\n${HIDDEN[2]} two\n${HIDDEN[2]} three\n` },
  });
  const from = git(repo.root, ['rev-parse', 'HEAD']);
  mkdirSync(join(repo.root, 'src', 'api'), { recursive: true });
  mkdirSync(join(repo.root, 'logs'), { recursive: true });
  writeFileSync(join(repo.root, 'src', 'api', 'client.gen.ts'), `export const g = '${HIDDEN[0]}';\n`);
  writeFileSync(join(repo.root, 'src', 'api', 'types.pb.ts'), `export const p = '${HIDDEN[0]}';\n`);
  writeFileSync(join(repo.root, 'logs', '12.log'), `${HIDDEN[1]}\n`);
  writeFileSync(join(repo.root, 'src', 'keep.ts'), `export const keep = 2;\n${big('keep')}`);
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: generated files and a log']);
  writeFileSync(join(repo.root, 'src', 'other.ts'), big('other'));
  writeFileSync(join(repo.root, 'src', 'api', 'client.gen.ts'), `export const g = '${HIDDEN[0]}';\nexport const h = '${HIDDEN[0]}';\n`);
  writeFileSync(join(repo.root, 'logs', '13.log'), `${HIDDEN[1]}\n`);
  git(repo.root, ['add', '-A']);
  git(repo.root, ['commit', '-q', '-m', 'feat: other']);
  git(repo.root, ['mv', 'logs/7.log', 'notes.md']);
  git(repo.root, ['commit', '-q', '-m', 'docs: the notes are reviewed again']);
  return { repo, from, to: git(repo.root, ['rev-parse', 'HEAD']) };
}

/**
 * @param {string} ctx
 */
function assertHidden(ctx) {
  const tree = tempDir('square2-dialect-tree-');
  extractTar(join(ctx, 'tree.tar'), tree);
  const archived = filesBelow(tree).map((f) => f.slice(tree.length + 1)).sort();
  for (const p of ['src/api/client.gen.ts', 'src/api/types.pb.ts', 'logs/12.log', 'logs/13.log']) assert.ok(!archived.includes(p), `${p} is not in the archive`);
  assert.ok(archived.includes('src/keep.ts') && archived.includes('notes.md'), archived.join(', '));
  for (const file of [...filesBelow(ctx), ...filesBelow(tree)]) {
    const text = readFileSync(file, 'latin1');
    for (const m of HIDDEN.slice(0, 2)) assert.ok(!text.includes(m), `${m} in ${file.slice(ctx.length)}`);
  }
  const context = JSON.parse(readFileSync(join(ctx, 'context.json'), 'utf8'));
  for (const p of ['src/api/client.gen.ts', 'src/api/types.pb.ts', 'logs/12.log', 'logs/13.log']) assert.equal(context.changed_lines[p], undefined, p);
  for (const call of context.calls) for (const lines of Object.values(call.changed_lines)) for (const p of ['src/api/client.gen.ts', 'src/api/types.pb.ts', 'logs/12.log', 'logs/13.log']) assert.equal(/** @type {any} */ (lines)[p], undefined, p);
  assert.ok(context.excluded.some((/** @type {any} */ e) => e.path === 'logs/12.log'), 'the context lists the excluded file');
  return context;
}

test('a brace glob of policy.generated and a repeated class of review.exclude hide their files from every diff, changed_lines and the archive', async () => {
  const { repo, from, to } = dialectRepo();
  const ctx = join(tempDir('square2-dialect-'), 'ctx');
  const r = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(r.code, 0, shown(r));
  const context = assertHidden(ctx);
  assert.equal(context.diff_mode, 'range');
  assert.ok(readFileSync(join(ctx, 'prompt.suffix.md'), 'utf8').includes('export const keep = 2;'), 'a reviewed file is still shown');
  const notes = readFileSync(join(ctx, 'prompt.suffix.md'), 'utf8');
  assert.ok(notes.includes(`+${HIDDEN[2]} one`), 'a file renamed out of an excluded path is shown whole, as a new file');
});

test('the same in the calls of a heavy range: no commit patch shows an excluded file', async () => {
  const { repo, from, to } = dialectRepo();
  const probe = join(tempDir('square2-dialect-probe-'), 'ctx');
  assert.equal((await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', probe], { cwd: repo.root, env: {} })).code, 0);
  const tokens = JSON.parse(readFileSync(join(probe, 'context.json'), 'utf8')).estimated_tokens;
  const budget = tokens.prefix + Math.ceil(tokens.suffix * 0.75);
  writeModelFile(repo.root, 'review', reviewSettings({ exclude: ['logs/[0-9]+.log'], max_input_tokens: budget }));
  assert.deepEqual(reviewConfig(reviewSettings({ max_input_tokens: budget })).errors, []);
  const ctx = join(tempDir('square2-dialect-'), 'ctx');
  const r = await reviewCli(['review', 'prepare', '--from', from, '--to', to, '--out', ctx], { cwd: repo.root, env: {} });
  assert.equal(r.code, 0, shown(r));
  const context = assertHidden(ctx);
  assert.equal(context.diff_mode, 'calls');
  assert.ok(context.calls.length >= 2, JSON.stringify(context.not_reviewed));
});
