# square² (方方)

square² keeps the architecture rules of a repository true. A repository declares its rules once,
as data, and square² checks the work tree against them, judges every change to them, and asks a
person for an approval before a rule gets weaker. It runs on Node.js 22 or later, has no runtime
dependency, and is vendored into the repository that uses it. Licence: MIT.

square² is not a linter and not a build system. It runs linters and other checks that the
repository already has, and it adds its own checks of the structure. It is not a hosted service:
everything runs in the repository and in its CI.

## The model

The model lives in `.square2/` as JSON files with fixed names: `policy.json` (the branch, the
approvers, the protected paths), `guardrails.json` (the rules), and, when needed,
`architecture.json` (units, layers, registries of generated files) and `review.json` (the
settings of the review). The evidence beside it: `baseline.json` (findings that existed before),
`exceptions.json` (findings allowed for a time) and `approvals.json` (approvals of a weaker model).

## A guardrail

A rule is a **guardrail**: a record with an id, a state and a **law**, one line that says what must
hold. A guardrail runs in `observe` (its findings are advisory) or in `enforce` (a new finding
fails). Every running guardrail has a **proof**: a defect it caught, shown by a replay on the
commit that introduced it, or a written decision, shown by an anchor line in a document. A
guardrail that an engine runs also has fixtures, files on which it must fire and must not fire,
and every check tests them first.

## The verdict of `check`

`square2 check` loads the model, runs every guardrail in `observe` and `enforce` on the work tree,
and gives one verdict: exit 0 (pass), 1 (a new finding, or a baseline entry that the tree no longer
needs) or 2 (no verdict: the model is invalid, a tool is missing, the self-test failed). Each new
finding is one line that names the fix:

```text
[APP-NO-CONSOLE] src/app.js:1 matches console.log( — Instead: use the logger of the application
```

While `check` runs its checks, no tracked or unignored path of the work tree changes (a change is
`[S2-WROTE]`, exit 2); the report of `--report` is written only after that, where the option names
it. The same tree gives the same lines.

## The judge

`square2 judge --base <rev>` compares the model, the evidence and the protected files of the base
with the result of merging the change into the base. It reads both trees as git objects and runs
nothing of the change. A change that weakens a rule needs an approval that is already in the base:
the judge prints each change and one digest, and an approver lands an entry with that digest on the
integration branch. In CI the judge is the copy of the tool that the base vendors, so a change that
replaces the tool is judged by the tool it replaces.

## The advisory review

Once a day, a model of another family than the commits' authors reviews the new commits on the
integration branch, in a read-only copy and with no GitHub token. Its findings become issues. It
never fails a job.

## Start

1. Copy `templates/consumer/` into the repository: `.square2/`, `.githooks/pre-push` and the three
   workflows under `.github/workflows/`. Replace the values marked CONSUMER.
2. Vendor the tool:
   `node <square2 checkout>/bin/square2.mjs vendor --from <path|git-url> --ref <rev>`.
3. Run `node tools/square2/bin/square2.mjs check`. The starter model has no guardrail yet, so it
   passes.
4. Turn on the hook (`git config core.hooksPath .githooks`) and the workflows, and make the judge
   and `check` required status checks.

The [guide](docs/guide.md) gives every step, also for adding a guardrail and approving a weaker
one.

## Documents

- [Guide](docs/guide.md): adopt the tool, add a guardrail, accept a finding, approve a weaker
  model, upgrade, go back, run the review.
- [Reference](docs/reference.md): every file and key of the model, the commands, the exit codes,
  the diagnostic codes, the report.
- [Trust model](docs/trust-model.md): the nine trust rules, the judge, and what the tool does not
  promise.
- [Decisions](docs/decisions.md): why the tool is built as it is.
- [Auth](docs/auth.md): the model access of the review.
- [Templates](templates/consumer/): the hook, the workflows and the starter model.
- [Contributing](CONTRIBUTING.md)

## Develop

```sh
npm install
npm run typecheck
npm test
```

The tests also need git, pnpm 12 and uv 0.13 on `PATH`. Licensed under MIT ([LICENSE](LICENSE)).
