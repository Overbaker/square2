import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GlobError, globProblem, globToRegExp, isPattern, matchAny, matchGlob } from '../../src/base/glob.mjs';
import { globHasLiteral } from '../../src/base/glob.mjs';

/** @param {[string, string, boolean][]} cases */
function check(cases) {
  for (const [path, glob, expected] of cases) assert.equal(matchGlob(path, glob), expected, `${JSON.stringify(path)} ~ ${glob}`);
}

test('** spans whole segments, zero or more', () => {
  check([
    ['a/b/c.ts', '**/*.ts', true],
    ['c.ts', '**/*.ts', true],
    ['a/b', 'a/**/b', true],
    ['a/x/y/b', 'a/**/b', true],
    ['a/xb', 'a/**/b', false],
    ['a/b/c', '**', true],
    ['a/b/c', 'a/**', true],
    ['a', 'a/**', false],
    ['ab/c', 'a/**', false],
  ]);
});

test('** inside a segment is a single-segment star', () => {
  check([
    ['a/xyz', 'a/x**', true],
    ['a/x/y', 'a/x**', false],
    ['a/xy', 'a/**y', true],
  ]);
});

test('* and ? stay inside one segment', () => {
  check([
    ['a/b/c', 'a/*', false],
    ['a/b', 'a/*', true],
    ['a/', 'a/*', true],
    ['a/bc', 'a/?c', true],
    ['a/c', 'a/?c', false],
    ['a/b/c', 'a?b/c', false],
    ['x/__init__.py', 'x/*_v*.py', false],
    ['x/ping_v1.py', 'x/*_v*.py', true],
  ]);
});

test('classes, with and without +, and negated classes', () => {
  check([
    ['p/001-init.sql', 'p/[0-9][0-9][0-9]-*.sql', true],
    ['p/01-init.sql', 'p/[0-9][0-9][0-9]-*.sql', false],
    ['v/123.txt', 'v/[0-9]+.txt', true],
    ['v/.txt', 'v/[0-9]+.txt', false],
    ['v/12a.txt', 'v/[0-9]+.txt', false],
    ['v/1.txt', 'v/[0-9].txt', true],
    ['v/12.txt', 'v/[0-9].txt', false],
    ['b', '[!a]', true],
    ['a', '[!a]', false],
    ['b', '[^a]', true],
    ['a', '[^a]', false],
    ['x/y', 'x[!a]y', false],
    ['x/y', 'x[^a]y', false],
    ['abc', '[!x]+', true],
  ]);
});

test('braces are alternatives, also nested and holding wildcards', () => {
  check([
    ['b.json', '{a,b}.json', true],
    ['c.json', '{a,b}.json', false],
    ['src/x.ts', 'src/*.{ts,tsx}', true],
    ['src/x.tsx', 'src/*.{ts,tsx}', true],
    ['src/x.js', 'src/*.{ts,tsx}', false],
    ['a/c', '{a,b/{c,d}}/c', true],
    ['b/d/c', '{a,b/{c,d}}/c', true],
    ['b/e/c', '{a,b/{c,d}}/c', false],
    ['lib/x/y.mjs', '{lib/**,src}/*.mjs', true],
    ['{a', '{a', true],
  ]);
});

test('a literal bracket is a class of one character', () => {
  check([
    ['app/[id]/x.ts', 'app/[[]id[]]/x.ts', true],
    ['app/i/x.ts', 'app/[[]id[]]/x.ts', false],
    ['app/[id]/x.ts', 'app/[id]/x.ts', false],
    ['app/i/x.ts', 'app/[id]/x.ts', true],
    ['a[', 'a[', true],
    ['[', '[[]', true],
    ['a', '[[]', false],
    [']', '[]]', true],
    ['a', '[]]', false],
  ]);
});

test('a negated class may hold ]: the negation comes off before the closing bracket is searched', () => {
  check([
    ['a', '[^]]', true],
    [']', '[^]]', false],
    ['a]', '[!]]', false],
    ['a', '[!]]', true],
    [']', '[!]]', false],
    ['x', '[!]a]', true],
    ['a', '[!]a]', false],
  ]);
});

test('a brace with one alternative is a group', () => {
  check([
    ['a', '{a}', true],
    ['{a}', '{a}', false],
    ['src/x.ts', 'src/{x}.ts', true],
  ]);
});

test('regular expression characters are literal', () => {
  check([
    ['a(1).txt', 'a(1).txt', true],
    ['a1.txt', 'a(1).txt', false],
    ['a+b$^|.txt', 'a+b$^|.txt', true],
    ['axtxt', 'a.txt', false],
  ]);
});

test('** spans names with a newline', () => {
  check([
    ['docs/a\nb/file.txt', 'docs/**/file.txt', true],
    ['docs/x\ny', 'docs/**', true],
  ]);
});

test('a leading ./ is ignored', () => {
  check([
    ['a/b', './a/b', true],
    ['a/b', '././a/*', true],
  ]);
});

test('globProblem: empty, absolute, backslash and ..', () => {
  assert.equal(globProblem(''), 'is empty');
  assert.equal(globProblem('   '), 'is empty');
  assert.equal(globProblem(/** @type {any} */ (null)), 'is empty');
  assert.equal(globProblem('/etc/x'), 'is absolute');
  assert.equal(globProblem('C:/x'), 'is absolute');
  assert.equal(globProblem('a\\b'), 'uses a backslash');
  assert.equal(globProblem('../a'), 'leaves the repository (..)');
  assert.equal(globProblem('a/../b'), 'leaves the repository (..)');
  assert.equal(globProblem('a/..b'), null);
  assert.equal(globProblem('a/**/*.ts'), null);
  for (const bad of ['', '/x', 'a\\b', '../a']) assert.throws(() => globToRegExp(bad), GlobError, bad);
  assert.throws(() => matchGlob('a', '../a'), /leaves the repository/);
});

test('matchAny', () => {
  assert.equal(matchAny('a/b.ts', ['x/**', '**/*.ts']), true);
  assert.equal(matchAny('a/b.js', ['x/**', '**/*.ts']), false);
  assert.equal(matchAny('a', []), false);
  assert.throws(() => matchAny('a', ['b', '/abs']), GlobError);
  assert.equal(matchAny('a', ['a', '/abs']), true);
});

test('isPattern', () => {
  for (const g of ['*', 'a?', '[a]', '{a,b}']) assert.equal(isPattern(g), true, g);
  for (const g of ['a/b.ts', 'a(1).txt']) assert.equal(isPattern(g), false, g);
});

test('a leading ./ is dropped before the checks; a glob that cannot be compiled is a problem', () => {
  assert.equal(globProblem('./'), 'is empty');
  assert.equal(globProblem('.//etc/passwd'), 'is absolute');
  assert.equal(globProblem('./C:/x'), 'is absolute');
  assert.match(String(globProblem('[z-a]')), /^cannot be compiled/);
  assert.throws(() => matchGlob('a', '[z-a]'), GlobError);
  for (const bad of ['./', './/etc/passwd', './C:/x']) assert.throws(() => globToRegExp(bad), GlobError, bad);
  assert.equal(globToRegExp('./a/*').source, globToRegExp('a/*').source);
  assert.equal(globToRegExp('a/**/[a-c]+.{ts,js}').source, '^a\\/(?:[\\s\\S]*\\/)?[a-c]+\\.(?:ts|js)$');
});

test('a negated class whose body starts or ends with - holds a literal -', () => {
  check([
    ['-', '[^-a]', false],
    ['a', '[^-a]', false],
    ['0', '[^-a]', true],
    ['b', '[^-a]', true],
    ['-', '[!-a]', false],
    ['0', '[!-a]', true],
    ['-', '[!a-]', false],
    ['b', '[!a-]', true],
    ['-', '[-a]', true],
    ['a', '[-a]', true],
    ['b', '[-a]', false],
    ['-', '[a-]', true],
    ['b', '[a-]', false],
    ['b', '[a-c]', true],
    ['-', '[a-c]', false],
    ['d', '[a-c]', false],
  ]);
  assert.equal(globProblem('[^-.]'), null);
  check([['x', '[^-.]', true], ['-', '[^-.]', false], ['.', '[^-.]', false], ['a/b', 'a[^-.]b', false]]);
});

test('a class is one unit inside braces', () => {
  check([
    [',', '{a,[,]}', true],
    ['a', '{a,[,]}', true],
    [']', '{a,[,]}', false],
    ['[,]', '{a,[,]}', false],
    ['}', '{a,[}]}', true],
    ['a', '{a,[}]}', true],
    [']', '{a,[}]}', false],
  ]);
});

test('[!], [^] and [] are literal text', () => {
  check([
    ['[!]', '[!]', true],
    ['!', '[!]', false],
    ['[^]', '[^]', true],
    ['^', '[^]', false],
    ['[]', '[]', true],
  ]);
});

test('repeats are limited: at most 3 in one path segment, at most 3 ** segments; ** segments in a row are one', () => {
  assert.equal(globProblem('*a'.repeat(8) + 'b'), 'has more than 3 repeats (* or a class with +) in one path segment');
  assert.equal(globProblem('*a*a*a*a'), 'has more than 3 repeats (* or a class with +) in one path segment');
  assert.equal(globProblem('[ab]+[ab]+*a*'), 'has more than 3 repeats (* or a class with +) in one path segment');
  assert.equal(globProblem('x/{*a*a*a*,b}'), 'has more than 3 repeats (* or a class with +) in one path segment');
  assert.equal(globProblem('*{a,b/*a*}*a*'), 'has more than 3 repeats (* or a class with +) in one path segment');
  assert.equal(globProblem('**/a/'.repeat(10) + 'z'), 'has more than 3 ** segments');
  assert.throws(() => matchGlob('a', '*a*a*a*a'), GlobError);
  assert.equal(globProblem('{test_*,*_test,*_spec,*.test}.py'), null);
  assert.equal(globProblem('*a*a*a'), null);
  assert.equal(globProblem('*a*a*a/*a*a*a/*a*a*a'), null);
  assert.equal(globProblem('**/a/**/b/**'), null);
  assert.equal(globProblem('{*a,b}/*a*a*a'), null);

  const stacked = '**/'.repeat(10) + 'z';
  assert.equal(globProblem(stacked), null);
  assert.equal(globToRegExp(stacked).source, globToRegExp('**/z').source);
  const paths = ['z', 'a/z', 'a/b/z', 'za', 'a/za', '', 'a', 'a/b', 'z/z', 'a/b/c/z', 'a/b/c'];
  for (const [many, one] of [['**/**/a', '**/a'], ['a/**/**', 'a/**'], ['**/**', '**'], ['x/**/**/**/y', 'x/**/y'], [stacked, '**/z']]) {
    for (const p of [...paths, 'x/y', 'x/a/y', 'x/a/b/y']) assert.equal(matchGlob(p, many), matchGlob(p, one), `${p} ~ ${many}`);
  }
});

test('globs at the limit answer fast on long segments and deep paths', () => {
  const seg = 'a'.repeat(255);
  const deep = Array.from({ length: 40 }, () => 'a'.repeat(40)).join('/');
  const globs = [
    '*a*a*ab', '[a]+*a*ab', '**/*a*a*ab', '*a*a*a/*a*a*a/*a*a*a/*a*a*ab', '**/*a*a*a/**/*a*a*a/**/*a*a*ab',
    '{*a*a*a,*b*b*b}/{*a*a*a,*b}/*a*a*ab', '**/a*/**/a*/**/*a*a*b', '**/'.repeat(10) + 'z',
  ];
  const started = Date.now();
  for (const g of globs) {
    assert.equal(globProblem(g), null, g);
    for (const p of [seg, `${seg}/${seg}`, deep, `${deep}/b`, 'a/'.repeat(30) + 'b']) matchGlob(p, g);
  }
  assert.equal(matchGlob(`${seg}b`, '*a*a*ab'), true);
  assert.equal(matchGlob(`${deep}/aaab`, '**/*a*a*ab'), true);
  assert.equal(globProblem('*{a,b/*a}*a*'), null);
  assert.equal(matchGlob(deep, '**/*a*a*ab'), false);
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('the limit on kept sets and steps of the matcher does not change results', () => {
  let seed = 7;
  /** @param {number} n */
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 15) % n; };
  /**
   * `*a` and `width` times `?` reaches one set of states for each pattern of `a` among the last
   * `width + 1` characters, so long random paths visit more sets than the matcher keeps.
   * @param {number} width
   * @param {string[]} alphabet
   * @param {number} count
   */
  const run = (width, alphabet, count) => {
    const glob = '*a' + '?'.repeat(width);
    const re = globToRegExp(glob);
    const sets = new Set();
    const steps = new Set();
    for (let k = 0; k < count; k++) {
      let p = '';
      const length = 1 + rnd(60);
      for (let i = 0; i < length; i++) {
        const window = [...p.slice(-(width + 1))].map((c) => (c === 'a' ? '1' : '0')).join('');
        const ch = /** @type {string} */ (alphabet[rnd(alphabet.length)]);
        sets.add(window);
        steps.add(`${window} ${ch}`);
        p += ch;
      }
      const expected = p.length >= width + 2 ? p[p.length - width - 1] === 'a' : p.length === width + 1 && p[0] === 'a';
      assert.equal(re.test(p), expected, p);
      assert.equal(matchGlob(p, glob), expected, `${p} ~ ${glob}`);
      assert.equal(matchGlob(p, glob), expected, `again: ${p} ~ ${glob}`);
    }
    return { sets: sets.size, steps: steps.size };
  };
  const manySets = run(11, ['a', 'b'], 3000);
  assert.ok(manySets.sets > 1024, `${manySets.sets} sets`);
  const manySteps = run(9, [...Array.from({ length: 99 }, () => 'a'), ...Array.from({ length: 99 }, (_, i) => String.fromCharCode(0x100 + i))], 12000);
  assert.ok(manySteps.steps > 65536, `${manySteps.steps} steps`);
});

test('globHasLiteral: a literal other than / and . in every alternative', () => {
  for (const glob of ['src/**', '**/*.ts', '*.md', 'square2-*/**', './src/**', 'a', '{a,b}/*', '{a,{b,c}}/*', '{a,*}/x', '[ab]x']) {
    assert.equal(globHasLiteral(glob), true, glob);
  }
  for (const glob of ['**', '*', '**/*', '**/*.*', '.*', '*/**', '?', '[ab]', '[!x]*/**', '**/[^s]*', '{**}', '{**,x}', '{a,*}/*', '{a,{b,*}}/*', '{[!s]*,s[!q]*}/**', '**/*.[a-z][a-z]?', '[!z]*/[!z]*/[!z]*/**']) {
    assert.equal(globHasLiteral(glob), false, glob);
  }
});

test('globHasLiteral refuses a malformed glob as the other functions do', () => {
  for (const glob of ['src/[z-a].ts', '', '/abs/**', '../x', 'a\\b']) assert.throws(() => globHasLiteral(glob), GlobError, glob);
});

test('globExamples: texts that the glob matches, each checked with the matcher', async () => {
  const { globExamples } = await import('../../src/base/glob.mjs');
  /** @type {[string, string[]][]} */
  const cases = [
    ['apps/web', ['apps/web']],
    ['app/[[]id[]]', ['app/[id]']],
    ['apps/[A-Z]', ['apps/A']],
    ['apps/[!]a]', ['apps/b', 'apps/0', 'apps/!']],
    ['apps/[]x]', ['apps/x', 'apps/]']],
    ['[!a-zA-Z0-9]', ['!']],
    ['x[0-9]+', ['x0']],
    ['a?', ['aa', 'a0', 'a!']],
    ['a/*.ts', ['a/a.ts', 'a/0.ts', 'a/!.ts']],
    ['{apps/web,packages/api}', ['apps/web', 'packages/api']],
    ['{a,{b,c}}/x{1,2}', ['a/x1', 'a/x2', 'b/x1', 'b/x2', 'c/x1', 'c/x2']],
    ['src/**/x.ts', ['src/x.ts']],
    ['./apps', ['apps']],
    ['a[', ['a[']],
  ];
  for (const [glob, expected] of cases) {
    const got = globExamples(glob);
    assert.deepEqual(got, expected, glob);
    for (const text of got) assert.equal(matchGlob(text, glob), true, `${glob} ${text}`);
  }
  assert.deepEqual(globExamples('{a,b,c,d}', 2), ['a', 'b']);
  for (const bad of ['', '../x', '/abs', 'a\\b']) assert.throws(() => globExamples(bad), GlobError, bad);
});

test('globExamples: only repository paths, up to three characters for each wildcard, bounded work', async () => {
  const { globExamples } = await import('../../src/base/glob.mjs');
  /** @type {[string, string][]} the first example of each glob of the test above */
  const firsts = [['apps/web', 'apps/web'], ['app/[[]id[]]', 'app/[id]'], ['apps/[A-Z]', 'apps/A'], ['apps/[!]a]', 'apps/b'], ['apps/[]x]', 'apps/x'], ['[!a-zA-Z0-9]', '!'], ['x[0-9]+', 'x0'], ['a?', 'aa'], ['a/*.ts', 'a/a.ts'], ['{apps/web,packages/api}', 'apps/web'], ['{a,{b,c}}/x{1,2}', 'a/x1'], ['src/**/x.ts', 'src/x.ts'], ['./apps', 'apps'], ['a[', 'a[']];
  for (const [glob, first] of firsts) assert.equal(globExamples(glob)[0], first, glob);
  assert.deepEqual(globExamples('[.][.]/**'), []);
  assert.deepEqual(globExamples('apps/[.][.]/[.][.]/**'), []);
  assert.deepEqual(globExamples('[.]'), []);
  assert.deepEqual(globExamples('apps/**'), ['apps/a', 'apps/0', 'apps/!']);
  assert.deepEqual(globExamples('**'), ['a', '0', '!']);
  for (const glob of ['[.][.]/**', '**', 'apps/**', '{.,..}/x', '*/**/*', '{a,.}/{b,..}/**', 'x/[.]*/y']) {
    for (const text of globExamples(glob)) {
      assert.ok(!text.startsWith('/') && text.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'), `${glob} ${text}`);
      assert.equal(matchGlob(text, glob), true, `${glob} ${text}`);
    }
  }
  const several = globExamples('apps/*/src/**/*.ts');
  assert.deepEqual(several.slice(0, 4), ['apps/a/src/a.ts', 'apps/a/src/0.ts', 'apps/a/src/!.ts', 'apps/0/src/a.ts']);
  assert.ok(several.some((text) => !matchGlob(text, 'apps/a/**')), 'another choice than the excluded one');
  assert.deepEqual(globExamples('apps/*/src/**/*.ts'), several, 'a stable order');
  assert.ok(globExamples('{a,b}'.repeat(15)).length === 16);
  assert.ok(globExamples('*/*/*', 5).length === 5);
  assert.deepEqual(globExamples('a', 0), []);
  for (const hostile of ['{a,'.repeat(500) + 'b' + '}'.repeat(500), '{'.repeat(500) + 'a' + ',b}'.repeat(500), '{a,b}'.repeat(30) + '[.][.]/[.]']) {
    assert.equal(globProblem(hostile), null);
    const examples = globExamples(hostile);
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      globExamples(hostile);
      best = Math.min(best, performance.now() - t0);
    }
    assert.ok(best < 250, `${hostile.slice(0, 20)}… took ${best} ms at best`);
    for (const text of examples) assert.equal(matchGlob(text, hostile), true);
  }
});

test('globCanMatchBelow: whether a path below a directory can match a glob', async () => {
  const { globCanMatchBelow } = await import('../../src/base/glob.mjs');
  /** @type {[string, string, boolean][]} */
  const cases = [
    ['out', 'out/*.txt', true],
    ['out', 'out', false],
    ['out', 'out/', false],
    ['a', 'a/{,}', false],
    ['out', 'other/*.txt', false],
    ['out/sub', 'out/*.txt', false],
    ['gen', 'gen/new/*.json', true],
    ['gen/new', 'gen/new/*.json', true],
    ['gen/old', 'gen/new/*.json', false],
    ['deep', 'deep/**/*.txt', true],
    ['deep/sub', 'deep/**/*.txt', true],
    ['deep/a/b/c', 'deep/**/*.txt', true],
    ['flat', 'deep/**/*.txt', false],
    ['any/where', '**/*.txt', true],
    ['x', '**', true],
    ['dir/a', 'dir/{a,b}/*.txt', true],
    ['dir/b', 'dir/{a,b}/*.txt', true],
    ['dir/c', 'dir/{a,b}/*.txt', false],
    ['dir', 'dir/{a,b}/*.txt', true],
    ['v1', 'v[0-9]/*.json', true],
    ['vx', 'v[0-9]/*.json', false],
    ['v12', 'v[0-9]+/*.json', true],
    ['abc', 'a?c/x', true],
    ['abc', 'a*/x', true],
    ['a', './a/x', true],
  ];
  for (const [dir, glob, expected] of cases) assert.equal(globCanMatchBelow(dir, glob), expected, `${dir}/ below ${glob}`);
  assert.throws(() => globCanMatchBelow('a', '/abs/*'), GlobError);
});

test('globProblem names a . segment after the leading ./ forms', () => {
  for (const g of ['.', './.', 'apps/./x/**', 'apps/x/./**', 'apps/x/.', '*/./x', '././a/./b']) assert.equal(globProblem(g), 'has a . segment, which no path holds', g);
  for (const g of ['./a/b', '././a/*', './.github/*', '.github/**', 'a/.hidden/**', '.../x']) assert.equal(globProblem(g), null, g);
  assert.throws(() => matchGlob('apps/x/a.ts', 'apps/./x/**'), GlobError);
});
