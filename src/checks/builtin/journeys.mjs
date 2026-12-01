import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ToolError } from '../../base/diagnostics.mjs';
import { globProblem, matchAny, matchGlob } from '../../base/glob.mjs';
import { unitOf } from '../../model/architecture.mjs';

/** @typedef {import('../../model/architecture.mjs').Architecture} Architecture */
/** @typedef {import('../../model/load.mjs').Model} Model */
/** @typedef {{ status: 'needs-owner-input', question: string }} OwnerQuestion */
/** @typedef {{ id: string, file: string, covers: string[], units: string[], consumes: string[], zones: string[], stores: string[], status: 'active'|'planned', hermetic: string, live: string | OwnerQuestion }} Journey */
/** @typedef {{ scripts?: Record<string, string>, journeyPolicy?: { hermetic?: string[] } }} RootPackage */

const MANIFEST = '.square2/architecture.json';

const HEADINGS = ['Sub-features', 'How to get to it', 'Driving it', 'Gotchas'];

const LIST_KEYS = /** @type {const} */ (['covers', 'units', 'consumes', 'zones', 'stores']);

/**
 * @param {string} message
 * @returns {ToolError}
 */
function journeyError(message) {
  return new ToolError('S2-MODEL', message, `fix the journey files, or the journeys section of ${MANIFEST}`);
}

/**
 * Why a path is not a normalised relative path, or null.
 * @param {unknown} path
 * @returns {string | null}
 */
export function relativePathProblem(path) {
  if (typeof path !== 'string' || path === '') return 'is empty';
  if (path.startsWith('/')) return 'is absolute';
  if (/^[A-Za-z]:/.test(path)) return 'has a drive prefix';
  if (path.includes('\\')) return 'holds a backslash';
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(path)) return 'holds a control character';
  if (/^\s|\s$/.test(path)) return 'starts or ends with white space';
  if (path.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'is not normalised (an empty, . or .. segment)';
  return null;
}

/**
 * @param {unknown} err
 * @returns {err is NodeJS.ErrnoException & { code: string, errno: number }} whether it is an error of the operating system
 */
function isOsError(err) {
  return err instanceof Error && typeof (/** @type {any} */ (err).errno) === 'number' && typeof (/** @type {any} */ (err).code) === 'string';
}

/**
 * @param {string} root
 * @param {string} path repository-relative
 * @returns {string} the text of the file; a missing file is `[S2-MODEL]`, a file that exists and
 * cannot be read is `[S2-TOOL]`; messages name the repository path
 */
function readText(root, path) {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch (err) {
    if (!isOsError(err)) throw err;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw journeyError(`${path} does not exist`);
    throw new ToolError('S2-TOOL', `cannot read ${path} (${err.code})`, 'make the file readable and run again');
  }
}

/**
 * @param {unknown} value
 * @returns {string} a value of the front matter for a message
 */
function shown(value) {
  return typeof value === 'string' ? value : String(JSON.stringify(value));
}

/**
 * The lines of the section "Driving it" of a journey body, outside fenced code blocks. Every one
 * of the four headings must be there.
 * @param {string} body
 * @returns {string[]}
 */
export function drivingLines(body) {
  const found = new Set();
  /** @type {string[]} */
  const lines = [];
  let section = '';
  let fence = '';
  for (const line of body.replaceAll('\r\n', '\n').split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && /** @type {string} */ (marker[1]).startsWith(fence) && !(/** @type {string} */ (marker[2])).trim()) fence = '';
    } else if (marker) fence = /** @type {string} */ (marker[1]);
    else if (line.startsWith('## ') || line.startsWith('# ')) {
      section = line.startsWith('## ') ? line.slice(3).trim() : '';
      found.add(section);
      continue;
    }
    if (section === 'Driving it') lines.push(line);
  }
  for (const h of HEADINGS) if (!found.has(h)) throw journeyError(`missing heading "## ${h}"`);
  return lines;
}

/**
 * @param {string} key
 * @param {string} value
 * @returns {unknown}
 */
function readValue(key, value) {
  if (key === 'live' && value === 'none') return value;
  if (key === 'status' || key === 'hermetic') {
    if (/^[A-Za-z][\w.-]*(?::[\w.-]+)*$/.test(value) && !/^(?:yes|no|y|n|on|off|true|false|null)$/i.test(value)) return value;
  }
  if (key === 'live' && value.startsWith('{') && value.match(/"(?:[^"\\]|\\.)*"/g)?.length !== 4) {
    throw journeyError('live must contain exactly two string fields: status and question');
  }
  try {
    return JSON.parse(value);
  } catch {
    throw journeyError(`${key} must use a JSON-quoted string, array or object for this value`);
  }
}

/**
 * @param {string} root
 * @param {string} file
 * @param {Architecture} m
 * @param {readonly string[]} files
 * @param {RootPackage} pkg
 * @returns {Journey}
 */
function readJourney(root, file, m, files, pkg) {
  const text = readText(root, file).replaceAll('\r\n', '\n');
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!header) throw journeyError('missing front matter');
  /** @type {Map<string, any>} */
  const fields = new Map();
  for (const line of /** @type {string} */ (header[1]).split('\n')) {
    const field = /^([a-z]+): +(.+)$/.exec(line);
    if (!field || ![...LIST_KEYS, 'status', 'hermetic', 'live'].includes(/** @type {string} */ (field[1]))) throw journeyError(`unrecognized field: ${line}`);
    const key = /** @type {string} */ (field[1]);
    if (fields.has(key)) throw journeyError(`duplicate ${key}`);
    fields.set(key, readValue(key, /** @type {string} */ (field[2]).trim()));
  }
  for (const key of LIST_KEYS) {
    const list = fields.has(key) ? fields.get(key) : [];
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && item.length)) throw journeyError(`${key} needs an array of strings`);
    fields.set(key, [...new Set(list)].sort());
  }
  /** @type {string[]} */
  const covers = fields.get('covers');
  if (!covers.length) throw journeyError('covers needs at least one path glob');
  for (const glob of covers) {
    const problem = globProblem(glob);
    if (problem) throw journeyError(`covers glob ${JSON.stringify(glob)} ${problem}`);
    if (!files.some((p) => matchGlob(p, glob))) throw journeyError(`covers glob "${glob}" matches no file`);
  }
  for (const key of /** @type {const} */ (['units', 'consumes', 'zones', 'stores'])) {
    /** @type {ReadonlyArray<{ id: string }>} */
    const references = key === 'consumes' ? m.units : m[key];
    for (const id of fields.get(key)) if (!references.some((e) => e.id === id)) throw journeyError(`unknown ${key} id "${id}"`);
  }
  const status = fields.get('status');
  const hermetic = fields.get('hermetic');
  const live = fields.get('live');
  if (status !== 'active' && status !== 'planned') throw journeyError('status must be active or planned');
  if (typeof hermetic !== 'string') throw journeyError(`hermetic must be a text, not ${shown(hermetic)}`);
  const script = typeof pkg.scripts === 'object' && pkg.scripts !== null && Object.hasOwn(pkg.scripts, hermetic) ? /** @type {unknown} */ (pkg.scripts[hermetic]) : undefined;
  if (!/^[\w][\w:.-]*$/.test(hermetic) || typeof script !== 'string' || !script.trim()) throw journeyError(`hermetic "${hermetic}" must name a root package script`);
  const allowed = pkg.journeyPolicy?.hermetic;
  if (!Array.isArray(allowed) || !allowed.includes(hermetic)) throw journeyError(`hermetic "${hermetic}" must be listed in package.json journeyPolicy.hermetic`);
  const liveObject = live !== null && typeof live === 'object' && !Array.isArray(live);
  if (!(typeof live === 'string' && live.trim()) &&
      !(liveObject && live.status === 'needs-owner-input' && typeof live.question === 'string' && live.question.trim().endsWith('?') && Object.keys(live).length === 2)) {
    throw journeyError('live must be a quoted command, none, or an object with status "needs-owner-input" and the owner question');
  }
  drivingLines(text.slice(header[0].length));
  return { id: posix.basename(file, '.md'), file, status, covers, units: fields.get('units'), consumes: fields.get('consumes'), zones: fields.get('zones'), stores: fields.get('stores'), hermetic, live };
}

/**
 * Every journey of the journeys directory, read from its front matter, with the tests of each unit
 * inside the hermetic script of the journeys that own or consume it.
 * @param {string} root
 * @param {Architecture} m
 * @param {readonly string[]} files
 * @returns {Journey[]}
 */
export function discoverJourneys(root, m, files) {
  const journeysOf = m.journeys;
  /** @type {RootPackage} */
  let pkg;
  const pkgText = readText(root, 'package.json');
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(pkgText);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw journeyError(`package.json cannot be read as JSON: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw journeyError('package.json is no JSON object');
  pkg = /** @type {RootPackage} */ (parsed);
  if (journeysOf.pattern !== '*.md') throw journeyError(`${journeysOf.dir}: journey pattern must be *.md`);
  const sources = files.filter((f) => posix.dirname(f) === journeysOf.dir && posix.basename(f) !== 'README.md' && f.endsWith('.md')).sort();
  if (!sources.length && journeysOf.status === 'active') throw journeyError(`${journeysOf.dir}: no journey files`);
  const journeys = sources.map((file) => {
    try {
      return readJourney(root, file, m, files, pkg);
    } catch (error) {
      if (error instanceof ToolError && error.code === 'S2-MODEL') throw journeyError(`${file}: ${error.message}`);
      throw error;
    }
  });
  if (!journeys.length) return journeys;
  const testFiles = journeysOf.test_files;
  if (!testFiles?.length) throw journeyError(`${journeysOf.dir}: declare journeys.test_files to identify unit tests`);
  const roots = journeysOf.hermetic_tests ?? {};
  for (const j of journeys) {
    if (!Object.hasOwn(roots, j.hermetic)) throw journeyError(`${j.file}: script "${j.hermetic}" has no declared hermetic_tests`);
  }
  /** @type {Map<string, string[]>} */
  const localTests = new Map();
  for (const file of files.filter((f) => matchAny(f, testFiles))) {
    const unit = unitOf(m.units, file);
    if (!unit) continue;
    const local = localTests.get(unit.id);
    if (local) local.push(file);
    else localTests.set(unit.id, [file]);
  }
  /** @param {string} script */
  const rootsOf = (script) => /** @type {string[]} */ (roots[script]);
  /** @type {string[]} */
  const problems = [];
  for (const unit of m.units) {
    const owners = journeys.filter((j) => j.units.includes(unit.id));
    const consumers = journeys.filter((j) => j.status === 'active' && j.consumes.includes(unit.id));
    const external = unit.tests ? files.filter((file) => matchAny(file, /** @type {string[]} */ (unit.tests))) : [];
    const tests = [...new Set([...(localTests.get(unit.id) ?? []), ...external])];
    for (const j of owners) {
      const missing = tests.filter((file) => !matchAny(file, rootsOf(j.hermetic)));
      if (missing.length) problems.push(`${j.file}: unit "${unit.id}" has tests outside script "${j.hermetic}": ${missing.join(', ')}`);
      else if (!tests.length && j.status === 'active') problems.push(`${j.file}: unit "${unit.id}" has no tests for script "${j.hermetic}"; declare its external tests or use consumes`);
    }
    if (!owners.length && consumers.length) {
      const missing = tests.filter((file) => !consumers.some((j) => matchAny(file, rootsOf(j.hermetic))));
      if (missing.length) problems.push(`unit "${unit.id}" has tests outside its consuming journeys (${consumers.map((j) => `${j.id}/${j.hermetic}`).join(', ')}): ${missing.join(', ')}`);
    }
  }
  if (problems.length) throw journeyError(problems.join('\n'));
  return journeys;
}

/**
 * @param {string} path
 * @returns {string} the path in NFC and lower case, to compare paths as a file system that folds both does
 */
function folded(path) {
  return path.normalize('NFC').toLowerCase();
}

/**
 * Run one create or write below the output directory; a failure of the file system is `[S2-TOOL]`.
 * @param {string} path below the output directory
 * @param {() => unknown} work
 */
function outputStep(path, work) {
  try {
    work();
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot write ${path} below the output directory (${err.code})`, 'make the output directory writable and run again');
  }
}

/**
 * Write the journey index `<journeys.dir>/README.md` and the catalogue `catalog` below `out`.
 * @param {{ root: string, model: Model, files: readonly string[] }} source
 * @param {string} catalog repository-relative path of the catalogue
 * @param {string} out the directory to write into
 * @returns {Journey[]}
 */
export function generateJourneys({ root, model, files }, catalog, out) {
  const m = model.architecture;
  if (!m) throw journeyError(`${MANIFEST} is missing, and the journeys need it`);
  const catalogProblem = relativePathProblem(catalog);
  if (catalogProblem) throw new ToolError('S2-USAGE', `the catalogue path ${JSON.stringify(catalog)} ${catalogProblem}`, 'name the catalogue with a normalised path relative to the output directory');
  const dirProblem = relativePathProblem(m.journeys.dir);
  if (dirProblem) throw journeyError(`journeys.dir ${JSON.stringify(m.journeys.dir)} ${dirProblem}`);
  const indexPath = `${m.journeys.dir}/README.md`;
  const low = folded(catalog);
  const lowIndex = folded(indexPath);
  if (low === lowIndex || low.startsWith(`${lowIndex}/`) || lowIndex.startsWith(`${low}/`)) {
    throw new ToolError('S2-USAGE', `the catalogue path ${JSON.stringify(catalog)} collides with the journey index ${indexPath}`, `name a catalogue path that is neither ${indexPath}, nor below it, nor a directory above it`);
  }
  if (posix.dirname(low) === folded(m.journeys.dir) && low.endsWith('.md')) {
    throw new ToolError('S2-USAGE', `the catalogue path ${JSON.stringify(catalog)} lies in the journey directory ${m.journeys.dir} and ends in .md, so it would be read as a journey`, 'name a catalogue path outside the journey directory, or one that does not end in .md');
  }
  const journeys = discoverJourneys(root, m, files);
  const index = ['<!-- Generated from journey front matter. -->', '# Verification journeys', '', '| Journey | Status | Hermetic script |', '| --- | --- | --- |'];
  for (const j of journeys) {
    const label = j.id.replace(/[\\|[\]\x60*_~&<>\r\n]/g, (ch) => `&#${ch.charCodeAt(0)};`);
    const href = encodeURIComponent(posix.basename(j.file)).replace(/[()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
    index.push(`| [${label}](${href}) | ${j.status} | \`pnpm run ${j.hermetic}\` |`);
  }
  outputStep(m.journeys.dir, () => mkdirSync(join(out, m.journeys.dir), { recursive: true }));
  outputStep(posix.dirname(catalog), () => mkdirSync(join(out, posix.dirname(catalog)), { recursive: true }));
  outputStep(indexPath, () => writeFileSync(join(out, indexPath), `${index.join('\n')}\n`));
  outputStep(catalog, () => writeFileSync(join(out, catalog), `${JSON.stringify(journeys, null, 2)}\n`));
  return journeys;
}
