import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';

const GUARDRAILS = [{ id: 'S2-A-B' }];

/**
 * @param {string} path
 * @param {string} subject
 */
const finalize = (path, subject) => finalizeFindings([{ guardrail: 'S2-A-B', path, subject }], GUARDRAILS);

test('a subject or a path with a lone surrogate is refused like one with a control character', () => {
  for (const lone of ['a\ud800b', 'a\udc00b']) {
    assert.throws(() => finalize('src/a.ts', lone), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && /lone surrogate in subject/.test(err.message), JSON.stringify(lone));
    assert.throws(() => finalize(`src/${lone}.ts`, 'x'), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && /lone surrogate in path/.test(err.message), JSON.stringify(lone));
  }
});

test('a text with a full surrogate pair keeps its fingerprint', () => {
  const [f] = finalize('src/\ud83d\ude00.ts', 'smile \ud83d\ude00 face');
  assert.equal(f?.fingerprint, 'adb18ae361f0f981a88e8d6f0c04cee109a2076bdf9be6b269abd07beb0bd903');
});
