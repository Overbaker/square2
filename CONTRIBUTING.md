# Contributing to square²

Bug reports, fixes and new checks are welcome. Open an issue before a large change of design.

## Local verification

You need Node.js 22 or later, and for the tests also git, pnpm 12 and uv 0.13 on `PATH`:

```sh
npm install
npm run typecheck
npm test
```

## Rules

1. **No runtime dependency.** The code under `src/` imports only `node:` modules and relative
   paths. A tool that only the tests use is a development dependency.
2. **Layers.** The code under `src/` is split into layers, and each layer imports only the layers
   that [the decisions](docs/decisions.md#layers-and-imports) allow for it; `judge` imports only
   `model` and `base`. `test/layers/layers.test.mjs` checks every import.
3. **One of each helper.** One glob matcher (`src/base/glob.mjs`), one process runner
   (`src/base/process.mjs`), one git helper, one schema validator, one canonical JSON writer, one
   line formatter, all in `src/base/`. Use them; do not add a second one.
4. **Tests beside the layer.** A test of a layer goes to `test/<layer>/`. A built-in check is
   tested under `test/builtin/`, an engine under `test/checks/`. An engine guardrail in a test has
   `bad` and `good` fixtures: the guardrail must fire on `bad` and not on `good`.
5. **Documents stay true.** `test/cli/docs.test.mjs` checks that every command, option, file,
   model key and diagnostic code that a document names exists. Change the document with the code.
6. **The public repository rule.** This repository never names a repository, product or person
   that uses it. Examples use `acme/widgets` and roles such as "an approver".
7. Keep a pull request to one concern.
