# square² in this repository

square² has three parts here:

- **Check** (`.github/workflows/square2-gate.yml`, `.githooks/pre-push`): the guardrails of
  `guardrails.json` run on the work tree. A new finding of a guardrail in `enforce` prints
  `[ID] path:line message — Instead: <the fix>` and fails; a finding of a guardrail in `observe` is
  advisory. Findings that existed before are kept in `baseline.json`; a finding that is allowed for a
  time is an entry of `exceptions.json`.
- **Judge** (`.github/workflows/square2-judge.yml`): a pull request cannot weaken the checks that judge
  it. The judge compares the model, the evidence and the protected files of the base with the result
  of merging the pull request, and asks for an approval that is already in the base (or in the pull
  request itself, when the policy sets `"approval_source": "candidate"`).
- **Review** (`.github/workflows/square2-review.yml`): once a day, a model from a different family
  than the commits' authors reviews the new commits on the integration branch. Findings become issues.

This file is the guide that travels with the vendored copy: it names every file and every key that a
start needs. The complete reference is `schemas/model.v2.json` in the vendored copy.

## Start

1. Copy the templates of square² (`templates/consumer/`) into the repository: `.square2/`,
   `.githooks/pre-push` and the three workflows under `.github/workflows/`.
2. Replace every value marked CONSUMER in the workflows and the hook, and the example values of the
   model files that "Settings" below names. If the vendored path is not `tools/square2`, change it
   in `policy.json`, in the hook and in all three workflows.
3. Vendor the tool: `node <square2 checkout>/bin/square2.mjs vendor --from <path|git-url> --ref <rev>`.
   It copies the tool into the `vendored_path` of `policy.json` (`tools/square2/`) and writes
   `.square2/lock.json`.
4. Run `node tools/square2/bin/square2.mjs check`. With no guardrail yet it passes.
5. Commit in the order that "Adoption" below gives for the judge job that you keep, and turn the
   parts on: the repository variables `SQ2_GATE_ENABLED` and `SQ2_REVIEW_ENABLED`, the hook with
   `git config core.hooksPath .githooks` (CONSUMER: or your package manager's `prepare` script), and
   the judge as a required status check once it has reported on a pull request.

## Adoption

The pull request that adds `.square2/policy.json` is the adoption: its base has no model to weaken
and no tool to run. The judge workflow looks for `.square2` in the base commit first; when the base
has no `.square2` entry, or a `.square2` directory without `policy.json`, it prints one line
`[S2-ADOPTION]`, passes, and extracts and runs no tool. Every later change is judged. A base whose
`.square2` is no directory, or whose `policy.json` is no regular file, a base that holds the model
but no tool at the vendored path, and a tool that has no `judge` command (a copy older than 0.2)
cannot judge: the job fails with "cannot judge".

The order depends on the job of `square2-judge.yml` that you keep:

- `judge` (event `pull_request_target`): GitHub takes the workflow file from the default branch, so
  the job runs only on pull requests opened after `square2-judge.yml` is on the integration branch.
  Land `square2-judge.yml` first, in a pull request of its own (the job does not run on it); then
  open the adoption, on which the job prints `[S2-ADOPTION]` and passes. If the workflow and the
  model land in one pull request, the job does not run on it and first runs on the next pull
  request. Make the job a required check only after it has reported on a pull request: a required
  check that never runs blocks the merge.
- `judge-pr` (event `pull_request`): the job runs on the adoption pull request itself, prints
  `[S2-ADOPTION]` and passes. Make it a required check after that run.

## Status: advisory

The check and the review block nothing on the server: a red gate run does not revert or stop
anything; its effect comes from the finding issues it opens and from the local pre-push hook. Review
findings never fail a job. The judge is the one part that is meant to block: make it a required
status check.

The local hook checks only a pushed commit that is the clean checked-out HEAD: it runs
`square2 check --cache-report`, which writes nothing into the work tree, and rejects the push on a
non-zero exit. Any other pushed commit, or a push from a work tree with changes, gets one notice and
is checked by CI. `git push --no-verify` skips the hook; the server-side gate still records the
finding as an issue.

After a check, the hook moves the report of that commit with `square2 archive` into
`square2-reports/` of the common git directory (usually `.git/square2-reports/`). The archive grows
by one file for every checked push, also when the same commit is pushed again. It is a record of
the checks that ran before pushes, for a person or a tool that compares them; no command of square²
reads it for a verdict, and it may be emptied at any time.

## Kill switches

Repository variables `SQ2_GATE_ENABLED` and `SQ2_REVIEW_ENABLED`: anything other than `true` turns the
workflow off. Removing files is not needed. The judge has no variable: it blocks only while it is a
required status check.

## The judge workflow

`square2-judge.yml` has two jobs; keep one and delete the other with its event:

- `judge`, on `pull_request_target`, for a private repository whose default branch is the integration
  branch. GitHub takes its workflow file from the default branch, so a pull request cannot remove its
  judge. It checks out nothing of the pull request.
- `judge-pr`, on `pull_request`, for a repository where the first event is not available (GitHub
  blocks it by default in a public repository). It is weaker: its workflow file comes from the pull
  request, so a pull request can change or remove it.

Both fetch the base and the head as git objects, extract the vendored tool of the base with
`git archive` and run that copy, so a pull request that replaces the tool is judged by the tool it
replaces.

A change that the judge reports needs an approval at the base: it prints one `[S2-POLICY]` line for
each change and `policy_digest: <hex>`. An entry with that digest in `.square2/approvals.json` on the
integration branch admits it, but only after the branch of the pull request is updated: the job
judges the base commit of its event, and a commit on the integration branch starts no new event for
the pull request. "Getting an approval" below gives the steps.

## Threat model

- `tools/square2/` is a vendored, hash-locked copy (`.square2/lock.json`). After a hand edit of the
  copy, every command that works on the repository exits 2 with `[S2-VENDOR]`; `vendor` itself
  (which writes a new copy and lock), `review run` and `review guard-env` (which work on no
  repository) do not compare. `judge` compares the copy that runs with the lock of the base commit,
  not of the work tree. The judge runs the copy of the base, so a change of the copy is a change of
  a protected file that needs an approval.
- The review model reads commit messages, code and issue text, all untrusted. It runs with no GitHub
  token and no checkout, in a read-only sandbox, with only the LLM key. Its output is validated
  against a schema and fully escaped before it is published; the worst case is a misleading issue.
- Only the gate's and the review's publish jobs hold an issues token. The gate only opens and updates
  finding issues and comments on the state issue; only the review writes the state issue's body, one
  review at a time (its own concurrency group), re-reading it first and moving it forward only.
- The judge holds a token that only reads the repository.
- The LLM key lives only in the `SQ2_AZURE_OPENAI_API_KEY` secret and reaches only the analyze job.

## What the judge does not guard

- An approval is an entry of `approvals.json` on the integration branch, and adding one is free for
  the judge. Whoever can merge into the integration branch can admit a weaker model in two pull
  requests. The `approver` of an entry is a name in the file, checked against `approvers`; it is no
  proof of who wrote the entry. Guard `.square2/` with a review rule of the host: an owners file
  (for example `.square2/ @your-approvers` in `CODEOWNERS`) with a required review by the approvers,
  or a rule on that path. CONSUMER: set it up before the first approval.
- The judge compares the model as data. It does not look whether the anchor line of a decision is
  still there or whether the fixtures of a guardrail still hold: a pull request that removes an
  anchor line or changes a fixture passes the judge, and `check` then gives no verdict (exit 2) or
  its self-test fails. Make `check` (the job `check` of `square2-gate.yml`) a required check of every
  pull request beside the judge, so that a model that does not load or a self-test that fails stops
  the pull request.

## Changing guardrails

A guardrail is a record of `guardrails.json` (its keys are under "Settings" below).
`square2 explain --guardrail <id>` shows one; `square2 replay --guardrail <id> --commit
<sha>` runs it on a commit and its first parent.

Adding a guardrail, with its fixtures and the decision that its proof points to, or raising its
state is free; removing it, lowering its state, narrowing its scope or changing its check needs an
approval (see "The judge workflow"). The judge compares the model files as data, so it needs no
glob for them; the vendored copy and `lock.json` are protected by the tool itself. Other files are
judged by `protected` (see "Settings"): a pull request that changes one needs an approval.

`square2 baseline shrink` drops baseline entries that the tree no longer has;
`square2 baseline grow --approval <id>` adds every new finding and cites a record of `approvals.json`.
`square2 exceptions lint` names the exceptions that have expired.

## Settings

The model files are JSON (`schemas/model.v2.json` of square²; JSON has no comments, so this section
says what to change). The values marked CONSUMER below are examples: replace them with your own.

Every JSON file under `.square2/` (`policy.json`, `guardrails.json`, `review.json`,
`approvals.json`, `exceptions.json`, `baseline.json`) is in canonical form: two-space indentation,
LF line ends, one final newline, every key once. The lists `guardrails`, `approvals` and
`exceptions` are sorted by `id`, and the list `entries` of `baseline.json` by `fingerprint`. Any
other form, also a hand edit with other indentation, is `[S2-MODEL]`; the examples below are in it.
The tool writes `baseline.json` and `lock.json` itself.

`policy.json`:

- `schema_version`: `2`.
- `$schema`: optional, a path or link to the schema for an editor; the tool does not read it.
- `branch`: the integration branch. The gate publishes issues only for pushes here, and the review
  runs on it. CONSUMER: your integration branch (also in the three workflows).
- `approvers`: who may approve a change that the judge reports or baseline growth. CONSUMER: your
  logins.
- `approval_source`: optional, where the judge reads the entries of `approvals.json`: `"base"`
  (the default) reads them from the base only; `"candidate"` reads them from the result of merging
  the pull request, so an approval may come in the pull request that it approves (see "One pull
  request"). The judge always reads this key and `approvers` from the base, and a change of either
  needs an approval. CONSUMER: optional.
- `protected`: paths whose change needs an approval: what the comparison of the model does not see
  and what runs the checks. The starter list holds the hook (`.githooks/pre-push`) and the square²
  workflows (`.github/workflows/square2-*.yml`): a pull request that weakens them could skip a
  check without touching the model. The model files are not listed: the judge compares them as
  data, so a new guardrail with its fixtures stays free. Every glob must match a file of the
  repository. CONSUMER: add your own paths: the configuration files of your engines (for example
  `.dependency-cruiser.cjs`, `eslint.config.mjs`, `oxlint.config.ts`, `ruff.toml`), the scripts that a `command`
  guardrail runs from a directory, and every other file that your guardrails depend on.
- `watched`: values inside tracked JSON files whose change needs an approval, as `<path>#<JSON
  pointer>`, for example `package.json#/scripts/test`. CONSUMER: optional.
- `max_exception_ttl_days`: the longest time an exception may live.
- `generated`: globs that no engine reads and the review skips. CONSUMER: your generated paths.
- `anchors`: globs of the tracked files that a decision proof may point into. The starter list holds
  `.square2/*.md`, so a decision can live in `.square2/decisions.md` (see "A first guardrail");
  every glob must match a file, and a wider list needs an approval. CONSUMER: to keep your
  decisions elsewhere, for example in `docs/decisions.md`, set it in the adoption pull request.
- `vendored_path`: where the vendored copy of square² lives (also in the hook and in all three
  workflows).
- `engines`: CONSUMER, only the engines your guardrails use, for example
  `"depcruise": { "config": ".dependency-cruiser.cjs" }`, `"eslint": { "config": "eslint.config.mjs" }`,
  `"oxlint": { "config": ".oxlintrc.json" }`
  and `"ruff": { "command": ["uvx", "ruff==<version>"] }`. A configuration that an engine finds by its
  default name is protected only when `protected` lists it.
- `env`: optional, exact names of environment variables that the programs which run your code
  (the engines, the units check with pnpm, uv and tsc, the prepare and generator commands of the
  registries, the journey commands of `impact --run`) receive besides the built-in allow-list, for
  example `["VITEST_MAX_WORKERS"]`. A token, a key or a GitHub variable is refused, and so is a
  fixed list of names known to carry or point to credentials, or to change how the tools load
  code, trust certificates or read their configuration (`LD_*`, `GIT_*`, `PNPM_CONFIG_*`,
  `NPM_CONFIG_*`, `YARN_*`, `COREPACK_*`, `OPENSSL_*`, `NODE_PATH`, `JAVA_TOOL_OPTIONS`,
  `SSL_CERT_FILE`, `NETRC`, `KUBECONFIG`, an `AUTH` word, ...; `docs/reference.md` of square² has
  the whole list). The list is not complete and cannot be: the gate is the approval of a name added
  here, and an approver treats every declared name as visible to the checked code, because its
  value reaches every program that runs your code. It needs square² 0.2.1 at
  the base: land the new copy first, then add `env`.
- `commands`: optional, the texts that a diagnostic prints as the fix, `check` and `generate`
  (default `square2 check` and `square2 generate`), for example your package script.
- `enforcement_file`: optional, a tracked file (for example `AGENTS.md`) whose enforcement block
  `square2 generate` writes with the laws of the guardrails; default none.

`guardrails.json` holds no guardrail yet. Each record of its list `guardrails` has these keys:

- `id`: the id that its findings print: words of letters and digits joined by `-`, for example
  `APP-NO-CONSOLE`. The prefix `ARCH-` belongs to the built-in checks.
- `kind`: `builtin`, `engine` or `external`.
- `state`: `proposed`, `observe` (its findings are advisory), `enforce` (a new finding fails),
  `demoted` or `retired`.
- `layer`: `author`, `gate`, `human`, `review` or `tests`; `gate` for an engine guardrail.
- `class`: `invariant` or `crutch`.
- `level`: a number from 1 to 4.
- `owner`: who answers for it.
- `law`: the rule, one line of plain text.
- `proof`: required. In `observe` and `enforce` it is the defect it comes from (`"kind": "failure"`
  with a `commit` of the history and its `replay` file) or a decision (`"kind": "decision"` with an
  `anchor` `<file>#<id>`, where the file matches `anchors` and holds the line `<a id="<id>"></a>`).
  The file of a decision and a replay report must be tracked by git (`git add` is enough). Only in
  `proposed`, `demoted` and `retired` may it be null.
- `check`: for an engine guardrail the `engine` and its `options`, for an external one the
  `external` kind and its `command`.
- `scope` and `exclude`: the globs that it reads and leaves out; an engine guardrail in `observe` or
  `enforce` needs a `scope`.
- `instead`: one line, what to do instead; an engine guardrail in `observe` or `enforce` needs it.
- `note`, `measure`, `retire_when`, `retire_only_when`, `compensates_for`: optional texts.
- `require_reason`: only for the engine `suppressions`: `true` reports only a suppression comment
  without a reason.

An engine guardrail in `observe` or `enforce` also needs two fixture trees:
`.square2/fixtures/<id>/bad/` (files on which it must fire) and `.square2/fixtures/<id>/good/` (files
on which it must not). Every check runs it on both first; the paths of `scope` are read inside each
tree.

`review.json` (the review is advisory):

- `language`: `en`, `zh` or `auto`.
- `notify`: logins mentioned once in each run digest (nowhere else). CONSUMER: your logins.
- `max_new_issues_per_run`: the cap on new issues of one run.
- `reviewers`: primary first; a reviewer in an author's family is used only when nothing else is
  configured. CONSUMER: `model` is your Azure OpenAI deployment name (also `vars.SQ2_REVIEW_MODEL`).
- `risk_paths`: groups touching these are reviewed first and keep their diffs when trimmed.
  CONSUMER: your risky paths.
- `exclude`: globs the review never reads; widening it needs an approval. CONSUMER: your vendored or
  third-party paths.
- `max_findings`, `max_input_tokens`, `max_calls_per_run`: the limits of one review run.
- `skip_note`: `true` puts a note on the state issue when nothing fits the input budget.
- `trailers`: CONSUMER, only if your commits carry trailers beyond Co-Authored-By. `author` names the
  trailers whose values name the writers (default Co-Authored-By), `change_id` the trailers that make
  a commit join that change's review group (default none), `provenance` further trailers kept in the
  commit messages the review reads, such as your reviewer trailer (default none).
- `budget`: the minutes budget, with a warning on the state issue above the pro-rata threshold
  times 1.2. A run is estimated as its wall time (`updated_at - run_started_at`) times its job count,
  default 1. The square² workflows run their jobs one after another, so 1 is right for them. For a
  workflow whose jobs run in parallel, set how many run at once in `jobs`, for example
  `"jobs": { "other-workflow.yml": 3 }`.

`review-context.md` is read by the reviewer as repository context. CONSUMER: describe your system.

## Approvals and exceptions

`.square2/approvals.json` holds `"schema_version": 2` and a list `approvals`. An entry counts only
when it is on the base of the pull request, or in the result of merging the pull request when the
base's policy sets `"approval_source": "candidate"`; adding one, or adding `policy_digest` to one,
is free. Each entry has these keys:

- `id`: a name of the approval, cited by `baseline grow --approval <id>`.
- `approver`: a login of `approvers`.
- `date`: `YYYY-MM-DD`.
- `reason`: why the weaker state is accepted.
- `adr`: where the decision is written, for example `.square2/decisions.md#no-console`.
- `policy_digest`: optional, the hex digest that the judge printed; the entry admits exactly the
  changes of that digest.

`.square2/exceptions.json` holds `"schema_version": 2` and a list `exceptions`. A new exception is a
change that needs an approval; removing one is free. Each entry has these keys:

- `id`: a name of the exception.
- `guardrail`: the id of the guardrail.
- `scope`: a path or a narrow glob of the files it covers.
- `reason`, `owner`, `adr`: why, who answers for it, and where the decision is written.
- `created_at` and `expires_at`: `YYYY-MM-DD`, at most `max_exception_ttl_days` apart.
- `fingerprint`: optional, one finding only.
- `renews`: optional, the id of the exception that it renews.

`.square2/baseline.json` is written by `square2 baseline grow --approval <id>` and
`square2 baseline shrink`. A new entry, or a higher count, is a change that needs an approval;
a removed entry is free.

## Getting an approval

Three ways, each on top of the example of "A first guardrail". The author works on the branch of
the pull request; an approver (a login of `approvers`) lands approvals on the integration branch,
each in a pull request of its own, which the judge passes because an approval is free to add. The
author never commits `.square2/approvals.json` on the branch: two edits of the same lines of that
file do not merge, and the judge then stops with `[S2-JUDGE]`.

### A weaker guardrail

1. The author changes `"state": "enforce"` to `"state": "observe"` in `.square2/guardrails.json`
   and opens a pull request. The judge job fails and prints:

   ```text
   [S2-POLICY] guardrails.APP-NO-CONSOLE.state — Instead: keep the constraint, or get an approval at the base
   policy_digest: <digest>
   ```

2. The approver lands this `.square2/approvals.json` on the integration branch, with the digest of
   step 1:

   ```json
   {
     "schema_version": 2,
     "approvals": [
       {
         "id": "weaken-no-console",
         "approver": "your-login",
         "date": "2026-12-01",
         "reason": "observe APP-NO-CONSOLE while the logger is introduced",
         "adr": ".square2/decisions.md#no-console",
         "policy_digest": "<digest>"
       }
     ]
   }
   ```

3. The author updates the branch of the pull request with the integration branch (a merge or a
   rebase). The job runs again on the new base, prints
   `policy_approval: weaken-no-console by your-login` and passes.

### A grown baseline

1. The approver first lands a record without a digest, so that `baseline grow` can cite it:

   ```json
   {
     "schema_version": 2,
     "approvals": [
       {
         "id": "grow-legacy",
         "approver": "your-login",
         "date": "2026-12-01",
         "reason": "src/legacy.js is replaced next quarter",
         "adr": ".square2/decisions.md#no-console"
       }
     ]
   }
   ```

2. The branch of the author holds a finding: `src/legacy.js` with the line `console.log("legacy");`.
   The author updates the branch with the integration branch, runs
   `node tools/square2/bin/square2.mjs baseline grow --approval grow-legacy` (it adds every new
   finding to `.square2/baseline.json`), commits `.square2/baseline.json` and opens the pull
   request. The judge job fails and prints:

   ```text
   [S2-POLICY] baseline.<fingerprint> — Instead: keep the constraint, or get an approval at the base
   policy_digest: <digest>
   ```

3. The approver adds the digest to the same record on the integration branch:

   ```json
   {
     "schema_version": 2,
     "approvals": [
       {
         "id": "grow-legacy",
         "approver": "your-login",
         "date": "2026-12-01",
         "reason": "src/legacy.js is replaced next quarter",
         "adr": ".square2/decisions.md#no-console",
         "policy_digest": "<digest>"
       }
     ]
   }
   ```

4. The author updates the branch again. The job prints `policy_approval: grow-legacy by your-login`
   and passes.

### A new exception

1. The author adds `src/debug.js` with the line `console.log("debug");` and this
   `.square2/exceptions.json` on the branch, and opens the pull request:

   ```json
   {
     "schema_version": 2,
     "exceptions": [
       {
         "id": "debug-output",
         "guardrail": "APP-NO-CONSOLE",
         "scope": "src/debug.js",
         "reason": "the debug entry point prints to the console until the logger lands",
         "owner": "your-team",
         "adr": ".square2/decisions.md#no-console",
         "created_at": "2026-12-01",
         "expires_at": "2027-02-28"
       }
     ]
   }
   ```

   `check` passes (the finding in `src/debug.js` is excepted); the judge job fails and prints:

   ```text
   [S2-POLICY] exceptions.debug-output — Instead: keep the constraint, or get an approval at the base
   policy_digest: <digest>
   ```

2. The approver lands this `.square2/approvals.json` on the integration branch:

   ```json
   {
     "schema_version": 2,
     "approvals": [
       {
         "id": "debug-output",
         "approver": "your-login",
         "date": "2026-12-01",
         "reason": "the debug entry point may print until the logger lands",
         "adr": ".square2/decisions.md#no-console",
         "policy_digest": "<digest>"
       }
     ]
   }
   ```

3. The author updates the branch. The job prints `policy_approval: debug-output by your-login` and
   passes.

### One pull request

The three ways above hold for the default, `"approval_source": "base"`. When the policy on the
integration branch sets `"approval_source": "candidate"`, the approval comes in the same pull
request, and the approver must still be a login of `approvers` of the policy on the integration
branch:

1. The author makes the change and opens the pull request. The judge job fails and prints the
   changes and the digest; each `Instead:` says to add an approval entry with the printed
   `policy_digest` to `.square2/approvals.json` in this change.
2. The author adds the entry with that digest to `.square2/approvals.json` in the same pull request
   and pushes. The job prints `policy_approval: <id> by <approver>` and passes.
3. When the integration branch moves and the digest changes, the job fails again with the new
   digest. The author replaces the digest in the entry and pushes.

Two open pull requests that both append an entry to `.square2/approvals.json` still do not merge
in git. The one that lands later merges the integration branch into its branch, keeps both
entries, and pushes.

## A first guardrail

This example adds a guardrail in `enforce` that keeps `console.log(` out of `src/`. It is free: the
judge passes a pull request that adds these four files to the starter.

`.square2/decisions.md`, the decision that the proof points to:

```markdown
# Decisions

<a id="no-console"></a>
## Application code does not write to the console

The application logs through its logger, so that every line has a level and a context.
```

`.square2/guardrails.json`:

```json
{
  "schema_version": 2,
  "guardrails": [
    {
      "id": "APP-NO-CONSOLE",
      "kind": "engine",
      "state": "enforce",
      "layer": "gate",
      "class": "invariant",
      "level": 2,
      "owner": "your-team",
      "law": "Application code does not write to the console.",
      "proof": {
        "kind": "decision",
        "anchor": ".square2/decisions.md#no-console"
      },
      "check": {
        "engine": "pattern",
        "options": {
          "pattern": "console\\.log\\("
        }
      },
      "scope": [
        "src/**"
      ],
      "instead": "use the logger of the application"
    }
  ]
}
```

`.square2/fixtures/APP-NO-CONSOLE/bad/src/app.js`, where it must fire:

```js
console.log("hello");
```

`.square2/fixtures/APP-NO-CONSOLE/good/src/app.js`, where it must not:

```js
export const hello = "hello";
```

Add the four files to git with `git add` before the check: the file of a decision must be tracked,
and an untracked one is `[S2-MODEL] ... is not tracked`. `node tools/square2/bin/square2.mjs check`
then plans `APP-NO-CONSOLE` and passes. A file of `src/`
that breaks the law, such as `src/app.js` with the line below, fails the check with
`[APP-NO-CONSOLE] src/app.js:1 matches console.log( — Instead: use the logger of the application`:

```js
console.log("hello");
```
