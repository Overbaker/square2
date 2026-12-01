import { resolve } from 'node:path';
import { absoluteContext, engineFailed, excludesOf, noticeProgram, optionsOf, relativeToRoot, ruleSelector, start } from '../engine-util.mjs';

/**
 * Parse the command protocol: one JSON object per line,
 * `{"path": "...", "line": 12, "subject": "..."}` (`line` optional).
 * Lines that are not such objects are ignored.
 * @param {string} stdout
 * @returns {{ path: string, line?: number, subject: string }[]}
 */
export function parseCommandOutput(stdout) {
  /** @type {{ path: string, line?: number, subject: string }[]} */
  const out = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t.startsWith('{')) continue;
    let o;
    try {
      o = JSON.parse(t);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.path !== 'string' || typeof o.subject !== 'string') continue;
    if (o.path.trim() === '' || o.subject.trim() === '') continue;
    /** @type {{ path: string, line?: number, subject: string }} */
    const item = { path: o.path, subject: o.subject };
    if (typeof o.line === 'number' && Number.isInteger(o.line) && o.line > 0) item.line = o.line;
    out.push(item);
  }
  return out;
}

/**
 * `options.argv` with `{root}` and `{repo}` substituted; a leading `node` runs the current Node.
 * @param {import('../index.mjs').Guardrail} guardrail
 * @param {string} root
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function commandArgv(guardrail, root, repoRoot) {
  const argv = optionsOf(guardrail).argv;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string' && a !== '')) {
    throw engineFailed(`guardrail ${guardrail.id} has no options.argv`, 'set options.argv to the command as a list of strings, for example ["node", "scripts/check.mjs", "{root}"]');
  }
  const out = /** @type {string[]} */ (argv).map((a) => a.replaceAll('{root}', root).replaceAll('{repo}', repoRoot));
  if (out[0] === 'node') out[0] = process.execPath;
  return out;
}

/**
 * @param {string} text
 * @param {string} path an absolute path
 * @returns {boolean} whether the path stands in the text as a whole: after the start, white space, a
 * quote, a bracket or `file://`, and before the end, a separator, white space, a quote, a bracket or a
 * full stop that ends the text or a sentence
 */
export function holdsPath(text, path) {
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:file://|(?<![^\\s"'\`(\\[=:,;<>]))${literal}(?=$|[/\\\\\\s"'\`)\\]:,;<>]|\\.(?:$|\\s))`).test(text);
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'command',
  fixtures: true,
  async check(context) {
    const ctx = absoluteContext(context);
    const repoRoot = ctx.model.root;
    const excludes = excludesOf(ctx.model);
    const checkouts = [...new Set([repoRoot, ctx.root, resolve(context.model.root), resolve(context.root)])];
    /** @type {import('../index.mjs').RawFinding[]} */
    const findings = [];
    for (const guardrail of ctx.guardrails) {
      const argv = commandArgv(guardrail, ctx.root, repoRoot);
      const written = /** @type {string} */ (optionsOf(guardrail).argv[0]);
      const res = await start(ctx.run, argv, { cwd: repoRoot, extraEnv: { SQUARE2_ROOT: ctx.root } }, { label: `the command of guardrail ${guardrail.id} (${written})`, missing: `install ${written} or fix check.options.argv of guardrail ${guardrail.id} in .square2/guardrails.json`, notice: ctx.notice, roots: [repoRoot, ctx.root] });
      const parsed = parseCommandOutput(res.stdout);
      if (res.code !== 0 && parsed.length === 0) {
        noticeProgram(ctx.notice, `guardrail ${guardrail.id}`, res, [repoRoot, ctx.root]);
        throw engineFailed(`guardrail ${guardrail.id}: command exited ${res.code} without finding lines`, 'make the command print one JSON object per finding, {"path": ..., "line": ..., "subject": ...}, or fix the error that its notices show');
      }
      const select = ruleSelector(guardrail, excludes);
      let pathInSubject = false;
      for (const p of parsed) {
        const path = relativeToRoot(ctx.root, p.path);
        if (!select(path)) continue;
        /** @type {import('../index.mjs').RawFinding} */
        const finding = { guardrail: guardrail.id, path, subject: p.subject, message: p.subject };
        if (p.line !== undefined) finding.line = p.line;
        findings.push(finding);
        pathInSubject ||= checkouts.some((c) => holdsPath(p.subject, c));
      }
      if (pathInSubject) {
        ctx.notice(`notice: guardrail ${guardrail.id}: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root`);
      }
    }
    return { findings, version: 'command', unknown: [] };
  },
};
