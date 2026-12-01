import { decision, engineGuardrail } from './model-fixture.mjs';

/** A stand-in for ruff: `--version` names the checkout; a line `BAD` of a file is a diagnostic. */
export const RUFF_STAND_IN = [
  "import { readFileSync } from 'node:fs';",
  "import { dirname, resolve } from 'node:path';",
  'const args = process.argv.slice(2);',
  "if (args.includes('--version')) { console.log(`ruff 0.6.0 (${resolve(dirname(process.argv[1]), '..')}/.venv/bin/ruff)`); process.exit(0); }",
  "const files = args.slice(args.indexOf('--') + 1);",
  "const out = files.filter((f) => readFileSync(f, 'utf8').includes('BAD')).map((f) => ({ code: 'X100', filename: f, message: 'bad line', location: { row: 1, column: 1 } }));",
  'console.log(JSON.stringify(out));',
  '',
].join('\n');

/** @returns {Record<string, any>} a ruff guardrail that runs the stand-in */
export function ruffGuardrail() {
  return { ...engineGuardrail(), id: 'S2-PY-RUFF', proof: decision('S2-PY-RUFF', 'no-vendor'), check: { engine: 'ruff' }, scope: ['**/*.py'], instead: 'fix the python' };
}

/** @type {Record<string, string>} */
export const RUFF_FILES = {
  'tools/ruff.mjs': RUFF_STAND_IN,
  '.square2/fixtures/S2-PY-RUFF/bad/a.py': 'BAD\n',
  '.square2/fixtures/S2-PY-RUFF/good/a.py': 'x = 1\n',
};
