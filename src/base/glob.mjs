/**
 * Repository-relative globs over POSIX paths: `**` (any number of whole segments), `*` and `?`
 * (within one segment), `[…]` classes (`!` or `^` negates, a following `+` repeats) and `{a,b}` alternatives.
 */

/** @type {Map<string, RegExp>} */
const cache = new Map();

const REGEX_SPECIAL = new Set(['\\', '^', '$', '.', '|', '+', '(', ')', '[', ']', '{', '}', '*', '?']);

export class GlobError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'GlobError';
  }
}

/**
 * @param {string} glob
 * @returns {string} the glob without its leading `./` segments
 */
function stripDot(glob) {
  return glob.replace(/^(?:\.\/)+/, '');
}

/** Most repeats (`*`, or a class followed by `+`) in one path segment, and most `**` segments in a glob. */
const MAX_SEGMENT_REPEATS = 3;
const MAX_GLOBSTARS = 3;

/**
 * @typedef {{ kind: 'lit', ch: string } | { kind: 'any' } | { kind: 'star' } | { kind: 'globstar', end: boolean }
 *   | { kind: 'class', negate: boolean, body: string, plus: boolean } | { kind: 'alt', alternatives: Token[][] }} Token
 */

/**
 * @param {string} glob
 * @returns {string} the glob with `**` segments that follow each other written as one
 */
function collapseGlobstars(glob) {
  return glob.replace(/(^|\/)\*\*(?:\/\*\*)+(?=\/|$)/g, '$1**');
}

/**
 * @param {string} glob
 * @param {number} i index of `[`
 * @returns {{ negate: boolean, body: string, close: number } | null} close is the index of the closing `]`;
 * null when the bracket is literal text
 */
function classAt(glob, i) {
  let start = i + 1;
  const negate = glob[start] === '!' || glob[start] === '^';
  if (negate) start++;
  const close = glob.indexOf(']', start + 1);
  if (close < 0) return null;
  return { negate, body: glob.slice(start, close), close };
}

/**
 * @param {string} glob
 * @param {number} start index just after `{`
 * @returns {{ alternatives: string[], end: number } | null} end is the index of the closing `}`
 */
function splitBraces(glob, start) {
  const alternatives = [];
  let depth = 0;
  let current = '';
  for (let i = start; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '[') {
      const cls = classAt(glob, i);
      if (cls) {
        current += glob.slice(i, cls.close + 1);
        i = cls.close;
        continue;
      }
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      if (depth === 0) {
        alternatives.push(current);
        return { alternatives, end: i };
      }
      depth--;
    }
    if (ch === ',' && depth === 0) {
      alternatives.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  return null;
}

/**
 * @param {string} glob
 * @returns {Token[]}
 */
function parse(glob) {
  /** @type {Token[]} */
  const tokens = [];
  for (let i = 0; i < glob.length; i++) {
    const ch = /** @type {string} */ (glob[i]);
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const segmentStart = i === 0 || glob[i - 1] === '/';
        const segmentEnd = i + 2 === glob.length || glob[i + 2] === '/';
        if (segmentStart && segmentEnd) {
          if (i + 2 === glob.length) {
            tokens.push({ kind: 'globstar', end: true });
            i += 1;
          } else {
            tokens.push({ kind: 'globstar', end: false });
            i += 2;
          }
          continue;
        }
        i += 1;
      }
      tokens.push({ kind: 'star' });
    } else if (ch === '?') {
      tokens.push({ kind: 'any' });
    } else if (ch === '[') {
      const cls = classAt(glob, i);
      if (!cls) {
        tokens.push({ kind: 'lit', ch });
        continue;
      }
      i = cls.close;
      const plus = glob[i + 1] === '+';
      if (plus) i++;
      tokens.push({ kind: 'class', negate: cls.negate, body: cls.body, plus });
    } else if (ch === '{') {
      const split = splitBraces(glob, i + 1);
      if (!split) {
        tokens.push({ kind: 'lit', ch });
        continue;
      }
      tokens.push({ kind: 'alt', alternatives: split.alternatives.map(parse) });
      i = split.end;
    } else {
      tokens.push({ kind: 'lit', ch });
    }
  }
  return tokens;
}

/**
 * @param {{ negate: boolean, body: string }} cls
 * @returns {string} the class as a regular expression class
 */
function classSource(cls) {
  const body = cls.body.replace(/[\\\]]/g, '\\$&').replace(/^-|-$/g, '\\-');
  return `[${cls.negate ? '^/' : ''}${body}]`;
}

/**
 * @param {Token[]} tokens
 * @returns {string} regular expression source without anchors
 */
function render(tokens) {
  let re = '';
  for (const t of tokens) {
    switch (t.kind) {
      case 'lit': re += REGEX_SPECIAL.has(t.ch) ? `\\${t.ch}` : t.ch; break;
      case 'any': re += '[^/]'; break;
      case 'star': re += '[^/]*'; break;
      case 'globstar': re += t.end ? '[\\s\\S]*' : '(?:[\\s\\S]*/)?'; break;
      case 'class': re += classSource(t) + (t.plus ? '+' : ''); break;
      case 'alt': re += `(?:${t.alternatives.map(render).join('|')})`; break;
    }
  }
  return re;
}

/**
 * What a glob fragment costs, as the most over every choice of brace alternatives: repeats in a
 * fragment without `/` (none), before its first `/` (first), after its last `/` (last), in a whole
 * segment inside it (inner), and its `**` segments (globstars).
 * @typedef {{ none: number, first: number, last: number, inner: number, globstars: number }} Cost
 */

/** @type {Cost} */
const EMPTY = { none: 0, first: -Infinity, last: -Infinity, inner: -Infinity, globstars: 0 };
/** @type {Cost} */
const REPEAT = { ...EMPTY, none: 1 };
/** @type {Cost} */
const SLASH = { none: -Infinity, first: 0, last: 0, inner: -Infinity, globstars: 0 };
/** @type {Cost} */
const GLOBSTAR = { ...EMPTY, globstars: 1 };

/**
 * @param {Cost} a
 * @param {Cost} b
 * @returns {Cost} the cost of `a` followed by `b`
 */
function then(a, b) {
  return {
    none: a.none + b.none,
    first: Math.max(a.first, a.none + b.first),
    last: Math.max(b.last, a.last + b.none),
    inner: Math.max(a.inner, b.inner, a.last + b.first),
    globstars: a.globstars + b.globstars,
  };
}

/**
 * @param {Token[]} tokens
 * @returns {Cost}
 */
function cost(tokens) {
  let c = EMPTY;
  for (const t of tokens) {
    if (t.kind === 'star' || (t.kind === 'class' && t.plus)) c = then(c, REPEAT);
    else if (t.kind === 'lit' && t.ch === '/') c = then(c, SLASH);
    else if (t.kind === 'globstar') c = then(c, t.end ? GLOBSTAR : then(GLOBSTAR, SLASH));
    else if (t.kind === 'alt') {
      const alternatives = t.alternatives.map(cost);
      /** @param {keyof Cost} k */
      const most = (k) => Math.max(...alternatives.map((a) => a[k]));
      c = then(c, { none: most('none'), first: most('first'), last: most('last'), inner: most('inner'), globstars: most('globstars') });
    }
  }
  return c;
}

/**
 * A state of the matcher: `test` reads one character and goes to `next`; `split` goes to every
 * state of `outs` without reading; `end` accepts.
 * @typedef {{ kind: 'test', test: (ch: string) => boolean, next: number } | { kind: 'split', outs: number[] } | { kind: 'end' }} State
 */

/** @param {string} ch */
const notSlash = (ch) => ch !== '/';
/** @param {string} ch */
const anyChar = (ch) => ch.length === 1;
/** @param {string} ch */
const isSlash = (ch) => ch === '/';

/**
 * Builds the states of `tokens` in front of the state `next`.
 * @param {Token[]} tokens
 * @param {number} next
 * @param {State[]} states
 * @returns {number} the first state
 */
function build(tokens, next, states) {
  /** @param {State} state */
  const add = (state) => states.push(state) - 1;
  let at = next;
  for (let k = tokens.length - 1; k >= 0; k--) {
    const t = /** @type {Token} */ (tokens[k]);
    if (t.kind === 'lit') {
      const ch = t.ch;
      at = add({ kind: 'test', test: (c) => c === ch, next: at });
    } else if (t.kind === 'any') {
      at = add({ kind: 'test', test: notSlash, next: at });
    } else if (t.kind === 'star' || (t.kind === 'globstar' && t.end)) {
      const loop = add({ kind: 'split', outs: [] });
      const step = add({ kind: 'test', test: t.kind === 'star' ? notSlash : anyChar, next: loop });
      /** @type {{ outs: number[] }} */ (states[loop]).outs = [step, at];
      at = loop;
    } else if (t.kind === 'globstar') {
      const slash = add({ kind: 'test', test: isSlash, next: at });
      const loop = add({ kind: 'split', outs: [] });
      const step = add({ kind: 'test', test: anyChar, next: loop });
      /** @type {{ outs: number[] }} */ (states[loop]).outs = [step, slash];
      at = add({ kind: 'split', outs: [at, loop] });
    } else if (t.kind === 'class') {
      const re = new RegExp(`^${classSource(t)}$`);
      /** @param {string} c */
      const test = (c) => re.test(c);
      if (t.plus) {
        const loop = add({ kind: 'split', outs: [] });
        const step = add({ kind: 'test', test, next: loop });
        /** @type {{ outs: number[] }} */ (states[loop]).outs = [step, at];
        at = step;
      } else {
        at = add({ kind: 'test', test, next: at });
      }
    } else {
      const target = at;
      at = add({ kind: 'split', outs: t.alternatives.map((alt) => build(alt, target, states)) });
    }
  }
  return at;
}

/**
 * A set of states the matcher can be in after some characters, closed under `split`; `next` keeps
 * the set reached over a character code, once computed.
 * @typedef {{ ids: number[], accept: boolean, kept: boolean, next: Map<number, Reached> }} Reached
 */

/**
 * A matcher that follows every state it can be in at once, so its time is the length of the path
 * times the size of the glob, whatever the glob holds. The sets it reaches and the steps between
 * them are kept in a table that fills while matching, up to a limit for each glob; beyond the limit
 * it computes each step without keeping it.
 * @typedef {{ states: State[], start: Reached, sets: Map<string, Reached>, steps: number }} Matcher
 */

/** Most sets of states, and most steps between them, that one glob keeps. */
const MAX_KEPT_SETS = 1024;
const MAX_KEPT_STEPS = 65536;

/** @type {Map<string, Matcher>} */
const matchers = new Map();
/** @type {Map<string, Matcher>} the matcher of each glob text seen before, leading `./` included */
const byText = new Map();

/**
 * @param {State[]} states
 * @param {number[]} from
 * @returns {number[]} the test and end states reachable without reading, in ascending order
 */
function closure(states, from) {
  const seen = new Set();
  const out = [];
  const stack = from.slice();
  while (stack.length > 0) {
    const s = /** @type {number} */ (stack.pop());
    if (seen.has(s)) continue;
    seen.add(s);
    const state = /** @type {State} */ (states[s]);
    if (state.kind === 'split') stack.push(...state.outs);
    else out.push(s);
  }
  return out.sort((a, b) => a - b);
}

/**
 * @param {Matcher} m
 * @param {number[]} ids
 * @returns {Reached} the kept set with these states, a new one kept while there is room, or a new one not kept
 */
function reach(m, ids) {
  const key = ids.join(',');
  const known = m.sets.get(key);
  if (known) return known;
  /** @type {Reached} */
  const set = { ids, accept: ids.some((s) => /** @type {State} */ (m.states[s]).kind === 'end'), kept: false, next: new Map() };
  if (m.sets.size < MAX_KEPT_SETS) {
    set.kept = true;
    m.sets.set(key, set);
  }
  return set;
}

/**
 * @param {Matcher} m
 * @param {Reached} from
 * @param {number} code
 * @returns {Reached} the set reached from `from` over the character with this code
 */
function step(m, from, code) {
  const ch = String.fromCharCode(code);
  const targets = [];
  for (const s of from.ids) {
    const state = /** @type {State} */ (m.states[s]);
    if (state.kind === 'test' && state.test(ch)) targets.push(state.next);
  }
  const to = reach(m, closure(m.states, targets));
  if (from.kept && to.kept && m.steps < MAX_KEPT_STEPS) {
    from.next.set(code, to);
    m.steps++;
  }
  return to;
}

/**
 * @param {State[]} states
 * @param {number} start
 * @returns {Matcher}
 */
function matcher(states, start) {
  /** @type {Matcher} */
  const m = { states, start: /** @type {Reached} */ (/** @type {unknown} */ (null)), sets: new Map(), steps: 0 };
  m.start = reach(m, closure(states, [start]));
  return m;
}

/**
 * @param {Matcher} m
 * @param {string} path
 * @returns {boolean}
 */
function runMatcher(m, path) {
  let set = m.start;
  for (let i = 0; i < path.length; i++) {
    if (set.ids.length === 0) return false;
    const code = path.charCodeAt(i);
    set = set.next.get(code) ?? step(m, set, code);
  }
  return set.accept;
}

/**
 * @param {string} key a glob without its leading `./`
 * @returns {RegExp | string} the compiled expression, or why it cannot be compiled
 */
function compile(key) {
  const cached = cache.get(key);
  if (cached) return cached;
  const tokens = parse(collapseGlobstars(key));
  const c = cost(tokens);
  if (Math.max(c.none, c.first, c.last, c.inner) > MAX_SEGMENT_REPEATS) {
    return `has more than ${MAX_SEGMENT_REPEATS} repeats (* or a class with +) in one path segment`;
  }
  if (c.globstars > MAX_GLOBSTARS) return `has more than ${MAX_GLOBSTARS} ** segments`;
  try {
    const re = Object.freeze(new RegExp(`^${render(tokens)}$`));
    /** @type {State[]} */
    const states = [{ kind: 'end' }];
    matchers.set(key, matcher(states, build(tokens, 0, states)));
    cache.set(key, re);
    return re;
  } catch (err) {
    return `cannot be compiled (${/** @type {Error} */ (err).message})`;
  }
}

/**
 * @param {string} glob
 * @returns {string | null} why the glob is not a valid repository-relative glob, or null
 */
export function globProblem(glob) {
  if (typeof glob !== 'string' || glob.trim() === '') return 'is empty';
  const key = stripDot(glob);
  if (key.trim() === '') return 'is empty';
  if (key.startsWith('/') || /^[A-Za-z]:/.test(key)) return 'is absolute';
  if (key.includes('\\')) return 'uses a backslash';
  if (key.split('/').some((s) => s === '..')) return 'leaves the repository (..)';
  if (key.split('/').some((s) => s === '.')) return 'has a . segment, which no path holds';
  const compiled = compile(key);
  return typeof compiled === 'string' ? compiled : null;
}

/**
 * @param {string} glob
 * @returns {RegExp} a frozen copy of the cached, frozen expression: a caller's `compile` (which rewrites
 * the expression before the frozen `lastIndex` makes it throw) cannot reach the next caller
 */
export function globToRegExp(glob) {
  const problem = globProblem(glob);
  if (problem) throw new GlobError(`glob "${glob}" ${problem}`);
  return Object.freeze(new RegExp(/** @type {RegExp} */ (cache.get(stripDot(glob)))));
}

/**
 * @param {string} path POSIX, repository-relative
 * @param {string} glob
 * @returns {boolean}
 */
export function matchGlob(path, glob) {
  let m = byText.get(glob);
  if (m === undefined) {
    globToRegExp(glob);
    m = /** @type {Matcher} */ (matchers.get(stripDot(glob)));
    byText.set(glob, m);
  }
  return runMatcher(m, path);
}

/**
 * @param {string} directory POSIX, repository-relative, without a trailing `/`
 * @param {string} glob
 * @returns {boolean} whether some path below the directory can match the glob: the matcher is still
 * alive after it read `directory/`
 */
export function globCanMatchBelow(directory, glob) {
  matchGlob('', glob);
  const m = /** @type {Matcher} */ (byText.get(glob));
  const text = `${directory}/`;
  let set = m.start;
  for (let i = 0; i < text.length; i++) {
    if (set.ids.length === 0) return false;
    const code = text.charCodeAt(i);
    set = set.next.get(code) ?? step(m, set, code);
  }
  return set.ids.some((s) => /** @type {State} */ (m.states[s]).kind === 'test');
}

/**
 * @param {string} path
 * @param {readonly string[]} globs
 * @returns {boolean}
 */
export function matchAny(path, globs) {
  return globs.some((g) => matchGlob(path, g));
}

/**
 * @param {string} glob
 * @returns {boolean} whether the glob has any wildcard
 */
export function isPattern(glob) {
  return /[*?[{]/.test(glob);
}

/** Characters tried for `?`, `*` and a class, in three groups: letters, digits, the other printable ASCII characters but `/` (the space last). */
const EXAMPLE_GROUPS = (() => {
  const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  const digits = [...'0123456789'];
  const others = [];
  for (let c = 0x21; c < 0x7f; c++) {
    const ch = String.fromCharCode(c);
    if (ch !== '/' && !letters.includes(ch) && !digits.includes(ch)) others.push(ch);
  }
  others.push(' ');
  return [letters, digits, others];
})();

/** Most complete texts, and most steps, that one call of globExamples looks at. */
const MAX_EXAMPLE_TEXTS = 1024;
const MAX_EXAMPLE_STEPS = 20_000;

/** @type {Map<string, Token[]>} the tokens of each glob that globExamples has read */
const exampleTokens = new Map();

/**
 * @param {(ch: string) => boolean} fits
 * @returns {string[]} up to three characters that fit: the first letter, digit and other character
 */
function exampleChars(fits) {
  return EXAMPLE_GROUPS.flatMap((group) => {
    const ch = group.find(fits);
    return ch === undefined ? [] : [ch];
  });
}

/**
 * @param {Token} t a token other than a brace group
 * @returns {string[]} the texts that the token gives, in order
 */
function tokenExamples(t) {
  if (t.kind === 'lit') return [t.ch];
  if (t.kind === 'globstar') return t.end ? ['', ...exampleChars(() => true)] : [''];
  if (t.kind === 'any' || t.kind === 'star') return exampleChars(() => true);
  if (t.kind === 'class') {
    const re = new RegExp(`^${classSource(t)}$`);
    return exampleChars((c) => re.test(c));
  }
  return [];
}

/**
 * @param {string} text
 * @returns {boolean} whether the text is a repository path: not empty, no leading `/`, no empty, `.` or `..` segment
 */
function isRepositoryPath(text) {
  return text !== '' && text.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Where an example is built: the token `i` of `tokens`, then the rest of `next`.
 * @typedef {{ tokens: Token[], i: number, next: Place | null }} Place
 */

/**
 * The texts of a token sequence, depth first, the choices in order, built one at a time with an
 * explicit stack; a brace group continues with the rest of the sequence, which is shared, not copied.
 * @param {Token[]} tokens
 * @param {{ texts: number, steps: number }} budget
 * @returns {Generator<string>}
 */
function* expandExamples(tokens, budget) {
  /** @type {{ place: Place | null, prefix: string }[]} */
  const stack = [{ place: { tokens, i: 0, next: null }, prefix: '' }];
  while (stack.length > 0 && budget.texts > 0 && budget.steps > 0) {
    budget.steps--;
    let { place, prefix } = /** @type {{ place: Place | null, prefix: string }} */ (stack.pop());
    while (place !== null && place.i === place.tokens.length) place = place.next;
    if (place === null) {
      budget.texts--;
      yield prefix;
      continue;
    }
    const t = /** @type {Token} */ (place.tokens[place.i]);
    const after = { tokens: place.tokens, i: place.i + 1, next: place.next };
    if (t.kind === 'alt') {
      for (let k = t.alternatives.length - 1; k >= 0; k--) {
        stack.push({ place: { tokens: /** @type {Token[]} */ (t.alternatives[k]), i: 0, next: after }, prefix });
      }
      continue;
    }
    const options = tokenExamples(t);
    for (let k = options.length - 1; k >= 0; k--) {
      const text = prefix + options[k];
      if (text.startsWith('/') || text.includes('//')) continue;
      stack.push({ place: after, prefix: text });
    }
  }
}

/**
 * Up to `limit` repository paths that the glob matches, each checked with the matcher, in a stable
 * order: a literal gives itself; `?`, `*` and a class give up to three characters that fit (a
 * letter, a digit, another printable character); a class with `+` gives one of them once; a `**`
 * segment gives no segment (at the end of the glob, also one segment); each alternative of a brace
 * group gives its own examples, in order. No example holds an empty, `.` or `..` segment.
 * @param {string} glob
 * @param {number} [limit]
 * @returns {string[]}
 */
export function globExamples(glob, limit = 16) {
  const problem = globProblem(glob);
  if (problem) throw new GlobError(`glob "${glob}" ${problem}`);
  const key = stripDot(glob);
  let tokens = exampleTokens.get(key);
  if (tokens === undefined) {
    tokens = parse(collapseGlobstars(key));
    exampleTokens.set(key, tokens);
  }
  /** @type {string[]} */
  const out = [];
  if (limit < 1) return out;
  for (const text of expandExamples(tokens, { texts: MAX_EXAMPLE_TEXTS, steps: MAX_EXAMPLE_STEPS })) {
    if (!out.includes(text) && isRepositoryPath(text) && matchGlob(text, glob)) {
      out.push(text);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * @param {Token[]} tokens
 * @returns {boolean} whether every choice of brace alternatives holds a literal other than `/` and `.`
 */
function holdsLiteral(tokens) {
  return tokens.some((t) => (t.kind === 'lit' && t.ch !== '/' && t.ch !== '.') || (t.kind === 'alt' && t.alternatives.every(holdsLiteral)));
}

/**
 * Whether every alternative of the glob holds at least one literal character other than `/` and
 * `.`. A class is never a literal; a brace group counts when every one of its alternatives holds
 * such a character.
 * @param {string} glob
 * @returns {boolean}
 */
export function globHasLiteral(glob) {
  const problem = globProblem(glob);
  if (problem) throw new GlobError(`glob "${glob}" ${problem}`);
  return holdsLiteral(parse(collapseGlobstars(stripDot(glob))));
}
