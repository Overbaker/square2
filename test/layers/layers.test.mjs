import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

/** @type {Record<string, string[]>} */
const ALLOWED = {
  cli: ['review', 'issues', 'learn', 'kernel', 'checks', 'judge', 'model', 'base'],
  review: ['issues', 'learn', 'kernel', 'checks', 'model', 'base'],
  issues: ['review', 'learn', 'kernel', 'checks', 'model', 'base'],
  learn: ['kernel', 'checks', 'model', 'base'],
  kernel: ['checks', 'model', 'base'],
  checks: ['model', 'base'],
  judge: ['model', 'base'],
  model: ['base'],
  base: [],
  'api.mjs': ['model', 'base'],
};

const CHECKED_LAYERS = ['base', 'model', 'judge', 'checks', 'kernel', 'learn'];
const GLOB_FILE = 'src/base/glob.mjs';
const GLOB_NAMES = ['matchGlob', 'matchAny', 'globMatch', 'globToRegExp'];

const RUNNER_FILE = 'src/base/process.mjs';
const DYNAMIC_LITERAL = /(?<![\w$.])import\s*\(\s*(['"])([^'"\n]+)\1/g;
const LOADER_NAMES = ['createRequire', 'getBuiltinModule', 'binding', 'dlopen'];

/**
 * @param {ts.Node | undefined} name
 * @returns {string | undefined} the text of a name, without the `#` of a private name
 */
function nameText(name) {
  if (!name) return undefined;
  if (ts.isPrivateIdentifier(name)) return name.text.replace(/^#/, '');
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && (ts.isStringLiteral(name.expression) || ts.isNoSubstitutionTemplateLiteral(name.expression))) return name.expression.text;
  return undefined;
}

/**
 * @param {ts.Expression} node
 * @returns {boolean} whether the expression is `process`, `….process` or `…['process']`
 */
function isProcess(node) {
  if (ts.isIdentifier(node)) return node.text === 'process';
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'process';
  if (ts.isElementAccessExpression(node)) return ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'process';
  return ts.isParenthesizedExpression(node) && isProcess(node.expression);
}

/**
 * @param {string} from the importing file
 * @param {ts.Expression | undefined} specifier
 * @returns {boolean} whether the specifier names the one glob file
 */
function isGlobFile(from, specifier) {
  return specifier !== undefined && ts.isStringLiteral(specifier)
    && posix.normalize(posix.join(posix.dirname(from), specifier.text)) === GLOB_FILE;
}

/**
 * One pass over a file: its import specifiers (the TypeScript pre-processor, plus every
 * `import('<s>')` anywhere in the text, comments included), whether it has a computed import,
 * the modules it loads without an import, and the names it defines.
 * @param {string} path
 * @param {string} text
 * @returns {{ specifiers: string[], computed: boolean, loaders: Set<string>, defined: Set<string> }}
 */
function analyze(path, text) {
  /** @type {Set<string>} */
  const specifiers = new Set(ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName));
  for (const m of text.matchAll(DYNAMIC_LITERAL)) specifiers.add(/** @type {string} */ (m[2]));
  const source = ts.createSourceFile('file.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  /** @type {Set<string>} */
  const fromGlob = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !isGlobFile(path, statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (clause?.name) fromGlob.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) fromGlob.add(element.name.text);
    }
  }

  let computed = false;
  /** @type {Set<string>} */
  const loaders = new Set();
  /** @type {Set<string>} */
  const defined = new Set();
  /** @param {string | undefined} name */
  const define = (name) => { if (name !== undefined) defined.add(name); };
  /** @param {ts.Expression} object @param {string} name */
  const load = (object, name) => loaders.add(isProcess(object) ? `process.${name}` : name);

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0];
      if (first === undefined || !ts.isStringLiteral(first)) computed = true;
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)
      && (node.expression.text === 'eval' || node.expression.text === 'Function')) {
      loaders.add(node.expression.text);
    }
    if (ts.isIdentifier(node) && node.text === 'createRequire') loaders.add('createRequire');
    if (ts.isPropertyAccessExpression(node) && LOADER_NAMES.includes(node.name.text)) load(node.expression, node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const key = node.argumentExpression.text;
      if (LOADER_NAMES.includes(key)) load(node.expression, key);
      if (key === 'process') loaders.add('process');
    }
    if (ts.isBindingElement(node)) {
      const key = nameText(node.propertyName ?? node.name);
      if (key !== undefined && LOADER_NAMES.includes(key)) loaders.add(key);
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      for (const n of [nameText(node.propertyName), nameText(node.name)]) {
        if (n !== undefined && LOADER_NAMES.includes(n)) loaders.add(n);
      }
    }

    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)
      || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node) || ts.isPropertyAssignment(node)) {
      define(nameText(node.name));
    } else if (ts.isShorthandPropertyAssignment(node)) {
      if (!fromGlob.has(node.name.text)) define(node.name.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      define(node.name.text);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      if (ts.isPropertyAccessExpression(left)) define(nameText(left.name));
      else if (ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression)) define(left.argumentExpression.text);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object'
      && node.expression.name.text === 'defineProperty') {
      const key = node.arguments[1];
      if (key !== undefined && ts.isStringLiteralLike(key)) define(key.text);
    } else if (ts.isExportSpecifier(node)) {
      const declaration = node.parent.parent;
      const local = nameText(node.propertyName ?? node.name);
      const reexport = declaration.moduleSpecifier !== undefined
        ? isGlobFile(path, declaration.moduleSpecifier)
        : local !== undefined && fromGlob.has(local);
      if (!reexport) define(nameText(node.name));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers: [...specifiers], computed, loaders, defined };
}

/**
 * @param {string} text
 * @returns {{ specifiers: string[], computed: boolean }}
 */
function scan(text) {
  const { specifiers, computed } = analyze('src/x.mjs', text);
  return { specifiers, computed };
}

/** @param {string} path @returns {string} */
function layerOf(path) {
  return path.split('/')[1] ?? '';
}

/**
 * @param {{ path: string, text: string }[]} files
 * @returns {string[]}
 */
function layerProblems(files) {
  /** @type {string[]} */
  const problems = [];
  for (const { path, text } of files) {
    const layer = layerOf(path);
    const { specifiers, computed, loaders, defined } = analyze(path, text);
    if (computed) problems.push(`${path} has a computed import`);
    for (const s of specifiers) {
      if (s === 'node:child_process' && path !== RUNNER_FILE) {
        problems.push(`${path} imports node:child_process: only ${RUNNER_FILE} starts programs`);
      }
      if (s.startsWith('node:')) continue;
      if (!s.startsWith('./') && !s.startsWith('../')) {
        problems.push(`${path} imports the package ${s}`);
        continue;
      }
      const target = posix.normalize(posix.join(posix.dirname(path), s));
      if (!target.startsWith('src/')) {
        problems.push(`${path} imports ${target}: outside src`);
        continue;
      }
      const targetLayer = layerOf(target);
      if (targetLayer !== layer && !(ALLOWED[layer] ?? []).includes(targetLayer)) {
        problems.push(`${path} imports ${target}: layer ${layer} may not import layer ${targetLayer}`);
      }
    }
    for (const name of loaders) problems.push(`${path} loads a module without an import: ${name}`);
    if (path === GLOB_FILE) continue;
    for (const name of GLOB_NAMES) {
      if (defined.has(name)) problems.push(`${path} defines ${name}: the one glob matcher is ${GLOB_FILE}`);
    }
  }
  return problems.sort();
}

/** @param {string} dir @returns {string[]} */
function mjsFiles(dir) {
  const abs = join(REPO, dir);
  if (!existsSync(abs)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...mjsFiles(rel));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(rel);
  }
  return out;
}

test('layerProblems on samples', () => {
  /** @param {string} path @param {string} text */
  const one = (path, text) => layerProblems([{ path, text }]);

  assert.deepEqual(one('src/judge/ratchet.mjs', "import { plan } from '../checks/index.mjs';\n"), [
    'src/judge/ratchet.mjs imports src/checks/index.mjs: layer judge may not import layer checks',
  ]);
  assert.deepEqual(one('src/kernel/run.mjs', "import { checks } from '../checks/index.mjs';\n"), []);
  assert.deepEqual(one('src/base/clock.mjs', 'import { load } from "../model/load.mjs";\n'), [
    'src/base/clock.mjs imports src/model/load.mjs: layer base may not import layer model',
  ]);
  assert.deepEqual(one('src/base/git.mjs', "import { run } from './process.mjs';\nimport { show } from './git/show.mjs';\n"), []);
  assert.deepEqual(one('src/base/process.mjs', "import { spawn } from 'node:child_process';\nimport * as fs from \"node:fs\";\n"), []);
  assert.deepEqual(one('src/base/glob.mjs', "import picomatch from 'picomatch';\n"), [
    'src/base/glob.mjs imports the package picomatch',
  ]);
  assert.deepEqual(one('src/checks/engines/eslint.mjs', "const m = await import('eslint');\n"), [
    'src/checks/engines/eslint.mjs imports the package eslint',
  ]);
  assert.deepEqual(one('src/model/load.mjs', "export { classify } from '../kernel/classify.mjs';\n"), [
    'src/model/load.mjs imports src/kernel/classify.mjs: layer model may not import layer kernel',
  ]);
  assert.deepEqual(one('src/base/version.mjs', "import pkg from '../../package.json' with { type: 'json' };\n"), [
    'src/base/version.mjs imports package.json: outside src',
  ]);
  assert.deepEqual(one('src/kernel/plan.mjs', 'export function globToRegExp(glob) {\n  return new RegExp(glob);\n}\n'), [
    'src/kernel/plan.mjs defines globToRegExp: the one glob matcher is src/base/glob.mjs',
  ]);
  assert.deepEqual(one('src/base/glob.mjs', 'export function globToRegExp(glob) {\n  return new RegExp(glob);\n}\n'), []);
  assert.deepEqual(one('src/kernel/impact.mjs', "import { matchGlob } from '../base/glob.mjs';\n"), []);

  const BASE_MODEL = 'src/base/x.mjs imports src/model/x.mjs: layer base may not import layer model';
  assert.deepEqual(one('src/base/x.mjs', "import { a, // note\n  b } from '../model/x.mjs';\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', "import { a /* note */ } from '../model/x.mjs';\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', "export*from '../model/x.mjs';\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', "import{a}from '../model/x.mjs';\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', "const m = await import('../model/x.mjs', { with: { type: 'json' } });\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', 'const m = await import(`../model/x.mjs`);\n'), ['src/base/x.mjs has a computed import', BASE_MODEL]);
  assert.deepEqual(one('src/base/x.mjs', "import { \u00fc } from '../model/x.mjs';\n"), [BASE_MODEL]);
  assert.deepEqual(one('src/judge/ratchet.mjs', "/** @type {import('../kernel/plan.mjs').Plan} */\nlet plan;\n"), [
    'src/judge/ratchet.mjs imports src/kernel/plan.mjs: layer judge may not import layer kernel',
  ]);
  assert.deepEqual(one('src/checks/engines/eslint.mjs', 'const name = "eslint";\nconst m = await import(name);\n'), [
    'src/checks/engines/eslint.mjs has a computed import',
  ]);
  assert.deepEqual(one('src/base/git.mjs', "import { execFile } from 'node:child_process';\n"), [
    'src/base/git.mjs imports node:child_process: only src/base/process.mjs starts programs',
  ]);
  assert.deepEqual(one('src/base/process.mjs', "import { execFile } from 'node:child_process';\n"), []);
  assert.deepEqual(one('src/kernel/run.mjs', "const u = import.meta.url;\n"), []);

  const KERNEL_GLOB = 'src/kernel/plan.mjs defines matchGlob: the one glob matcher is src/base/glob.mjs';
  assert.deepEqual(one('src/kernel/plan.mjs', 'export const api = { matchGlob(p, g) { return p === g; } };\n'), [KERNEL_GLOB]);
  assert.deepEqual(one('src/kernel/plan.mjs', 'class M { static matchGlob(p, g) {} }\n'), [KERNEL_GLOB]);
  assert.deepEqual(one('src/kernel/plan.mjs', 'const local = (p, g) => 1; export { local as matchGlob };\n'), [KERNEL_GLOB]);
  assert.deepEqual(one('src/kernel/plan.mjs', 'export const api = { matchGlob: (p, g) => p === g };\n'), [KERNEL_GLOB]);
  assert.deepEqual(one('src/kernel/plan.mjs', 'const matchGlob = 1;\nexport const api = { matchGlob };\n'), [KERNEL_GLOB]);
  assert.deepEqual(one('src/kernel/plan.mjs', "import { matchGlob } from '../base/glob.mjs';\nexport const hit = matchGlob('a', '*');\n"), []);
  assert.deepEqual(one('src/kernel/plan.mjs', "import { matchGlob as m } from '../base/glob.mjs';\nconst x = { y: m('a', '*') };\n"), []);
  assert.deepEqual(one('src/base/x.mjs', "import { createRequire } from 'node:module';\nconst m = createRequire(import.meta.url)('../model/x.mjs');\n"), [
    'src/base/x.mjs loads a module without an import: createRequire',
  ]);
  assert.deepEqual(one('src/base/git.mjs', "const cp = process.getBuiltinModule('node:child_process');\n"), [
    'src/base/git.mjs loads a module without an import: process.getBuiltinModule',
  ]);
  assert.deepEqual(one('src/base/x.mjs', "const fs = process.binding('fs');\n"), [
    'src/base/x.mjs loads a module without an import: process.binding',
  ]);
  assert.deepEqual(one('src/base/x.mjs', "const fs = globalThis.process['binding']('fs');\n"), [
    'src/base/x.mjs loads a module without an import: process.binding',
  ]);

  for (const layer of ['model', 'judge', 'checks', 'kernel', 'learn']) {
    assert.deepEqual(one(`src/${layer}/x.mjs`, "import { execFile } from 'node:child_process';\n"), [
      `src/${layer}/x.mjs imports node:child_process: only src/base/process.mjs starts programs`,
    ]);
  }

  /** @param {string} text @param {string[]} names */
  const loads = (text, names) => assert.deepEqual(one('src/base/x.mjs', text), names.map((n) => `src/base/x.mjs loads a module without an import: ${n}`).sort(), text);
  loads("const { binding } = process;\nbinding('fs');\n", ['binding']);
  loads("const p = process;\np.getBuiltinModule('node:child_process');\n", ['getBuiltinModule']);
  loads("globalThis['process'].binding('fs');\n", ['process', 'process.binding']);
  loads("globalThis['process']['binding']('fs');\n", ['process', 'process.binding']);
  loads("import * as m from 'node:module';\nm['createRequire'](import.meta.url);\n", ['createRequire']);
  loads("import { 'createRequire' as cr } from 'node:module';\n", ['createRequire']);
  loads('export const make = typeof createRequire;\n', ['createRequire']);
  loads("export { createRequire as make } from 'node:module';\n", ['createRequire']);
  loads('process.dlopen(module, path);\n', ['process.dlopen']);
  loads("eval('x');\n", ['eval']);
  loads("new Function('return 1')();\n", ['Function']);
  loads("Function('return 1')();\n", ['Function']);
  loads('const binding = 1;\nfunction f(binding) { return binding + 1; }\nexport const x = { binding, y: f(binding) };\n', []);

  /** @param {string} text @param {string} [name] */
  const defines = (text, name = 'matchGlob') => assert.deepEqual(one('src/kernel/plan.mjs', text), [
    `src/kernel/plan.mjs defines ${name}: the one glob matcher is src/base/glob.mjs`,
  ], text);
  defines('export function matchGlob(p, g) { return p === g; }\n');
  defines('export const x = function matchGlob() {};\n');
  defines('class matchGlob {}\n');
  defines('export const C = class matchGlob {};\n');
  defines('class M { #matchGlob(p, g) {} }\n');
  defines('class M { static matchGlob = 1; }\n');
  defines('export const o = { get matchGlob() { return 1; } };\n');
  defines('export const o = { set matchGlob(v) {} };\n');
  defines('export function make(matchGlob) { return { matchGlob }; }\n');
  defines('export let matchGlob;\n');
  defines('const api = {};\napi.matchGlob = (p, g) => p === g;\n');
  defines("const api = {};\nconst f = () => 1;\napi['matchAny'] = f;\n", 'matchAny');
  defines("const api = {};\nconst f = () => 1;\nObject.defineProperty(api, 'matchAny', { value: f });\n", 'matchAny');
  defines("export { local as matchGlob } from './other.mjs';\n");

  /** @param {string} text */
  const none = (text) => assert.deepEqual(one('src/kernel/plan.mjs', text), [], text);
  none("export { matchGlob, matchAny } from '../base/glob.mjs';\n");
  none("import { matchGlob } from '../base/glob.mjs';\nexport { matchGlob };\n");
  none("import { matchGlob } from '../base/glob.mjs';\nexport const ctx = { matchGlob };\n");
  none("const { matchGlob } = await import('../base/glob.mjs');\n");
  none("import * as glob from '../base/glob.mjs';\nconst { matchGlob } = glob;\n");
  none("export function run({ matchGlob }) { return matchGlob('a', '*'); }\n");

  none('// never call import(specifier)\n');
  none('export const msg = "do not use import(x)";\n');
  assert.deepEqual(one('src/kernel/plan.mjs', 'const name = "x";\nexport const m = import(name);\n'), ['src/kernel/plan.mjs has a computed import']);
  assert.deepEqual(one('src/kernel/plan.mjs', "const name = 'x.mjs';\nexport const m = import('./' + name);\n"), ['src/kernel/plan.mjs has a computed import']);
});

test('the layers under src follow the table', () => {
  const files = CHECKED_LAYERS.flatMap((layer) => mjsFiles(`src/${layer}`))
    .map((path) => ({ path, text: readFileSync(join(REPO, path), 'utf8') }));
  assert.deepEqual(layerProblems(files), []);
});

test('only src/base/process.mjs imports node:child_process under src/base', () => {
  const importers = mjsFiles('src/base')
    .filter((path) => scan(readFileSync(join(REPO, path), 'utf8')).specifiers.includes('node:child_process'));
  assert.deepEqual(importers, [RUNNER_FILE]);
});

test('only src/base/process.mjs imports node:child_process under the checked layers', () => {
  const importers = CHECKED_LAYERS.flatMap((layer) => mjsFiles(`src/${layer}`))
    .filter((path) => scan(readFileSync(join(REPO, path), 'utf8')).specifiers.includes('node:child_process'));
  assert.deepEqual(importers, [RUNNER_FILE]);
});

test('layerProblems on samples of the cli, review, issues and api rows', () => {
  /** @param {string} path @param {string} text */
  const one = (path, text) => layerProblems([{ path, text }]);

  for (const layer of ['review', 'issues', 'learn', 'kernel', 'checks', 'judge', 'model', 'base']) {
    assert.deepEqual(one('src/cli/x.mjs', `import { a } from '../${layer}/x.mjs';\n`), []);
  }
  for (const layer of ['issues', 'learn', 'kernel', 'checks', 'model', 'base']) {
    assert.deepEqual(one('src/review/x.mjs', `import { a } from '../${layer}/x.mjs';\n`), []);
  }
  for (const layer of ['review', 'learn', 'kernel', 'checks', 'model', 'base']) {
    assert.deepEqual(one('src/issues/x.mjs', `import { a } from '../${layer}/x.mjs';\n`), []);
  }
  for (const from of ['review', 'issues']) {
    for (const layer of ['cli', 'judge']) {
      assert.deepEqual(one(`src/${from}/x.mjs`, `import { a } from '../${layer}/x.mjs';\n`), [
        `src/${from}/x.mjs imports src/${layer}/x.mjs: layer ${from} may not import layer ${layer}`,
      ]);
    }
  }
  assert.deepEqual(one('src/api.mjs', "import { loadModel } from './model/load.mjs';\nimport { matchGlob } from './base/glob.mjs';\n"), []);
  for (const layer of ['cli', 'review', 'issues', 'learn', 'kernel', 'checks', 'judge']) {
    assert.deepEqual(one('src/api.mjs', `import { a } from './${layer}/x.mjs';\n`), [
      `src/api.mjs imports src/${layer}/x.mjs: layer api.mjs may not import layer ${layer}`,
    ]);
  }
  for (const layer of ['learn', 'kernel', 'checks', 'judge', 'model', 'base']) {
    assert.deepEqual(one(`src/${layer}/x.mjs`, "import { a } from '../api.mjs';\n"), [
      `src/${layer}/x.mjs imports src/api.mjs: layer ${layer} may not import layer api.mjs`,
    ]);
  }
});

test('every file under src follows the table', () => {
  const files = mjsFiles('src').map((path) => ({ path, text: readFileSync(join(REPO, path), 'utf8') }));
  assert.ok(files.some((f) => f.path === 'src/api.mjs'), 'src/api.mjs is checked');
  for (const layer of Object.keys(ALLOWED).filter((l) => !l.endsWith('.mjs'))) {
    assert.ok(files.some((f) => layerOf(f.path) === layer), `the layer ${layer} is checked`);
  }
  assert.deepEqual(files.map((f) => layerOf(f.path)).filter((layer) => !(layer in ALLOWED)), [], 'every file of src is in a row of the table');
  assert.deepEqual(layerProblems(files), []);
});

test('only src/base/process.mjs imports node:child_process under src', () => {
  const importers = mjsFiles('src')
    .filter((path) => scan(readFileSync(join(REPO, path), 'utf8')).specifiers.includes('node:child_process'));
  assert.deepEqual(importers, [RUNNER_FILE]);
});

test('layerProblems refuses node:child_process in every layer but the one runner', () => {
  /** @param {string} path @param {string} text */
  const one = (path, text) => layerProblems([{ path, text }]);
  for (const path of ['src/cli/x.mjs', 'src/review/x.mjs', 'src/issues/x.mjs', 'src/api.mjs']) {
    assert.deepEqual(one(path, "import { execFile } from 'node:child_process';\n"), [
      `${path} imports node:child_process: only src/base/process.mjs starts programs`,
    ]);
  }
});
