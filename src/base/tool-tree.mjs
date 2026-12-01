import { Buffer } from 'node:buffer';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareStrings } from './canonical-json.mjs';
import { ToolError } from './diagnostics.mjs';
import { sha256Hex } from './fingerprint.mjs';

const INSTEAD = 'remove the link or special file from the copy of the tool, or vendor the tool again';

/**
 * File bytes for hashing: a text file (no NUL byte) with CRLF turned into LF, so that a checkout
 * with `core.autocrlf` hashes the same.
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
function normalized(bytes) {
  if (bytes.includes(0)) return bytes;
  return Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/**
 * Every regular file under `dir`, repository-relative with `/`, sorted. A symbolic link or a
 * special file is refused.
 * @param {string} dir
 * @returns {string[]}
 */
function toolFiles(dir) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const pending = [''];
  while (pending.length > 0) {
    const sub = /** @type {string} */ (pending.pop());
    for (const name of readdirSync(join(dir, sub))) {
      const rel = sub === '' ? name : `${sub}/${name}`;
      const st = lstatSync(join(dir, rel));
      if (st.isSymbolicLink()) throw new ToolError('S2-VENDOR', `the copy of the tool holds the symbolic link ${rel}`, INSTEAD);
      if (st.isDirectory()) pending.push(rel);
      else if (st.isFile()) out.push(rel);
      else throw new ToolError('S2-VENDOR', `the copy of the tool holds the special file ${rel}`, INSTEAD);
    }
  }
  return out.sort(compareStrings);
}

/**
 * The tree hash of a copy of the tool: sha256 of the sorted lines `path NUL sha256(bytes) LF`
 * of every regular file under `dir`, where a text file counts with LF line ends. The command
 * `vendor` writes it into `.square2/lock.json`, and the judge compares its running copy with it.
 * A link, a special file or a file system error (the code, without a path) is `[S2-VENDOR]`.
 * @param {string} dir
 * @returns {string}
 */
export function toolTreeSha256(dir) {
  try {
    const lines = toolFiles(dir).map((p) => `${p}\0${sha256Hex(normalized(readFileSync(join(dir, p))))}\n`);
    return sha256Hex(lines.join(''));
  } catch (err) {
    const { code, errno } = /** @type {NodeJS.ErrnoException} */ (err ?? {});
    if (err instanceof ToolError || typeof code !== 'string' || typeof errno !== 'number') throw err;
    throw new ToolError('S2-VENDOR', `the copy of the tool cannot be read (${code})`, 'run a complete copy of the tool that every user can read');
  }
}
