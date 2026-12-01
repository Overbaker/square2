#!/usr/bin/env node
import { dataOnStdout, internalErrorLine, main } from '../src/cli/main.mjs';

const argv = process.argv.slice(2);
const dataCommand = dataOnStdout(argv, null);

/**
 * @typedef {{ name: string, stream: NodeJS.WriteStream, stopped: boolean }} Out
 */
/** @type {Out} */
const stdout = { name: 'standard output', stream: process.stdout, stopped: false };
/** @type {Out} */
const stderr = { name: 'standard error', stream: process.stderr, stopped: false };
let failed = false;

/**
 * @param {Out} to
 * @param {string} text
 */
function write(to, text) {
  if (!to.stopped) to.stream.write(text);
}

/**
 * @param {Out} own
 * @param {Out} other
 * @param {boolean} otherTakesLines whether a line about this stream may go to the other one
 */
function watch(own, other, otherTakesLines) {
  own.stream.on('error', (/** @type {Error & { code?: string }} */ err) => {
    if (own.stopped) return;
    own.stopped = true;
    if (err.code === 'EPIPE') return;
    failed = true;
    const code = typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code) ? err.code : 'error';
    if (otherTakesLines) write(other, `[S2-TOOL] cannot write ${own.name} (${code})\n`);
  });
}
watch(stdout, stderr, true);
watch(stderr, stdout, !dataCommand);
process.on('exit', () => {
  if (failed) process.exitCode = 2;
});

main(argv, {
  cwd: process.cwd(),
  env: process.env,
  stdout: (t) => write(stdout, t),
  stderr: (t) => write(stderr, t),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    write(dataCommand ? stderr : stdout, `${internalErrorLine(err, [process.cwd()])}\n`);
    write(stderr, `${err instanceof Error && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 2;
  },
);
