# square² in this repository

square² has two parts here:

- **Gate** (`.github/workflows/square2-gate.yml`, `.githooks/pre-push`): deterministic rules from
  `.square2/rules/`, a ratcheting baseline and expiring exceptions. A new violation prints
  `[ID] path:line message — Instead: <the fix>`.
- **Review** (`.github/workflows/square2-review.yml`): once a day, a model from a different family
  than the commits' authors reviews the new commits on the integration branch. Findings become issues.

## Status: advisory

Nothing here blocks a merge or a push on the server. A red gate run does not revert or stop anything;
its effect comes from the finding issues it opens and from the local pre-push hook. Review findings
never fail a job.

The local hook runs `square2 check --rev <commit>` on every commit being pushed (in a temporary
worktree, writing nothing into the repository) and rejects the push on a non-zero exit. It is activated with `git config core.hooksPath .githooks` (CONSUMER: or your
package manager's `prepare` script). `git push --no-verify` skips it; the server-side gate still
records the violation as an issue.

## Kill switches

Repository variables `SQ2_GATE_ENABLED` and `SQ2_REVIEW_ENABLED`: anything other than `true` turns the
workflow off. Removing files is not needed.

## Threat model

- `tools/square2/` is a vendored, hash-locked copy (`.square2/lock.json`); a hand edit makes every
  command exit 2 with `[S2-VENDOR-TAMPERED]`. This catches accidents, not a committer who changes
  policy on purpose: review of the commit must catch that.
- The review model reads commit messages, code and issue text, all untrusted. It runs with no GitHub
  token and no checkout, in a read-only sandbox, with only the LLM key. Its output is validated
  against a schema and fully escaped before it is published; the worst case is a misleading issue.
- Only the gate's and the review's publish jobs hold an issues token. The gate only opens and updates
  finding issues and comments on the state issue; only the review writes the state issue's body, one
  review at a time (its own concurrency group), re-reading it first and moving it forward only.
- The LLM key lives only in the `SQ2_AZURE_OPENAI_API_KEY` secret and reaches only the analyze job.

## Changing rules

A rule is admitted only from a real past defect: `born_from: <sha>` plus `.square2/replay/<id>.json`
showing it fires on that commit and not on its parent (`square2 replay --rule <id> --commit <sha>`).
See square²'s `docs/dune-rules.md`.

## Settings

The model files are JSON (`schemas/model.v2.json` of square²). The values marked CONSUMER below are
examples: replace them with your own.

`policy.json`:

- `branch`: the integration branch. The gate publishes issues only for pushes here, and the review
  runs on it. CONSUMER: your integration branch (also in `.github/workflows/square2-gate.yml`).
- `approvers`: who may approve a weaker model or baseline growth. CONSUMER: your logins.
- `protected`: paths whose change needs an approval.
- `max_exception_ttl_days`: the longest time an exception may live.
- `generated`: globs that are never gated or reviewed. CONSUMER: your generated paths.
- `vendored_path`: where the vendored copy of square² lives.
- `engines`: CONSUMER, only the engines your guardrails use, for example
  `"depcruise": { "config": ".dependency-cruiser.cjs" }`, `"eslint": { "config": "eslint.config.mjs" }`
  and `"ruff": { "command": ["pipx", "run", "ruff==<version>"] }`.

`guardrails.json` holds no guardrail yet.

`review.json` (the review is advisory):

- `language`: `en`, `zh` or `auto`.
- `notify`: logins mentioned once in each run digest (nowhere else). CONSUMER: your logins.
- `max_new_issues_per_run`: the cap on new issues of one run.
- `reviewers`: primary first; a reviewer in an author's family is used only when nothing else is
  configured. CONSUMER: `model` is your Azure OpenAI deployment name (also `vars.SQ2_REVIEW_MODEL`).
- `risk_paths`: groups touching these are reviewed first and keep their diffs when trimmed.
  CONSUMER: your risky paths.
- `exclude`: globs the review never reads. CONSUMER: your vendored or third-party paths.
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
