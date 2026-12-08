# Trust model

Why square² can be trusted to say no, and where that trust ends. For the steps, see the
[guide](guide.md); for every key and code, see the [reference](reference.md).

## The nine trust rules

1. **Deterministic.** The same tree, the same base and the same tool give the same exit code, the
   same lines and the same report. Findings are sorted. A finding is the data of its check (path
   relative to the root, line, subject, message, fix), and `check` changes no text of it. A
   diagnostic and `engine_versions` of the report are the tool's own text and show the repository
   root and the checked tree as `.`. The same tree at two paths gives the same lines and report,
   with one exception: the subject and the message of a finding are what the check gave (for an
   engine, the text that its tool reports), and the fingerprint is made from the subject, so a
   check that gives a text with the path of the checkout gets a line and a fingerprint that differ
   between checkouts; for a `command` guardrail, whose program is given the root, `check` prints a
   notice that says so, and it changes nothing. The line of a check whose program failed holds its
   exit code and no text that the program printed; a finding holds only what its engine reports as the finding (path, line,
   message). The last lines of a failed program (at most twenty, crash locations of Node not
   counted, in their order, paths and secret-looking lines replaced) go out as notices on standard
   error, or the one notice `<label>: it printed nothing`.
2. **Check never writes.** No tracked or unignored path changes during `check`. A change is
   `[S2-WROTE]`, exit 2.
3. **Ratchet.** Old findings can become fewer, never more. A stale baseline entry fails `check`;
   a grown baseline needs an approval.
4. **The fix is named.** Each finding is one line `[ID] path message — Instead: fix`.
5. **The base judges the change.** A change cannot weaken the checks that judge it. The judge reads
   the candidate as data and runs none of it.
6. **A person holds the key.** A weaker model needs an approval record that is already in the base,
   by an approver that the base names.
7. **Restricted environment.** Every program that the tool starts gets an allow-listed
   environment and no shell.
8. **Small trusted base.** No runtime dependency; the tool is vendored and locked by hash; the
   judge runs before any install step.
9. **No consumer name.** This public repository names no repository, product or person that uses
   it.

## What `check` decides

`check` gives one verdict for a work tree: exit 0, 1 or 2. Exit 2 means "no verdict": the model
is invalid, a tool is missing, a guardrail could not be judged, the self-test failed or the tree
was written. Exit 2 is never a pass.

`check` reads no baseline, exception or approval of another commit. A branch that adds a baseline
entry or an exception passes `check`; the judge is what reports that entry. One check of `check`
reads the base commit: the reserved-file check of an entry with `append_only` lists the files of
the base: the merge base of HEAD with `--base <rev>`, else with `origin/<branch>`, else with
`origin/HEAD`. When none of them resolves, an entry with `append_only` stops `check` with
`[S2-HISTORY] reserved entry <id> is append_only, and the base commit cannot be resolved`, exit 2,
and the entries without `append_only` are checked on the tree alone; `--base <rev>` names the base
and is the way out, for example in a clone without a remote. A failure proof names a commit, and
`check` resolves it in the history of HEAD.

## The judge

### What it compares

`square2 judge --base <rev> --head <rev>` compares the base tree with the result of merging the
head into the base:

- the model: `policy.json`, both guardrail files, `architecture.json` and `review.json`, field by
  field, in the direction that the schema marks as weaker;
- the evidence: a new baseline fingerprint or a higher count, a new exception, a wider scope or a
  later expiry of one; removing evidence is free, and approvals are free to add;
- protected files, by git object (mode and object id): the globs of `protected` of the base, the
  vendored directory, `lock.json`, every file named in the arguments of a `command` guardrail of the
  base, and the configuration path of each engine in `engines` of the base;
- watched values: the values that `watched` of the base names inside tracked JSON files.

Each change is one `[S2-POLICY]` line. The judge prints one `policy_digest` for the whole list.
An entry of the base's `approvals.json` with that digest, whose `approver` is in the base's
`approvers`, admits the list; then the judge exits 0 and prints `policy_approval`.

A configuration file that an engine finds by its default name is protected only when `protected`
lists it.

### Where it runs

The judge reads git objects only: no checkout, no work-tree file, no hook, no program of the
candidate. The merge reads its attributes from the base tree, reads no system or user
configuration of git, and is refused in a clone that defines a merge driver.

The judge is the base's copy of the tool. The workflow `square2-judge.yml` fetches the base and the
head as objects, extracts the vendored directory of the base with `git archive`, and runs that
copy. The copy checks its tree hash against `lock.json` of the base. So a change that replaces the
tool is judged by the tool it replaces.

### The two jobs of the workflow

- `judge`, on `pull_request_target`. GitHub takes the workflow file from the default branch, so a
  pull request cannot change or remove its judge. Its token only reads the repository, and it
  checks out nothing of the head. This is the strong job, for a private repository whose default
  branch is the integration branch.
- `judge-pr`, on `pull_request`. GitHub takes this workflow file from the pull request itself, so a
  pull request can change or remove the job. **This job is weaker.** It exists for a repository
  where `pull_request_target` is not available, for example a public repository where GitHub
  blocks that event by default.

A consumer keeps one of the two jobs. Three more limits of the workflow:

- **A required check is matched by its name.** A pull request can add another workflow with a job
  of the same name that passes. A repository rule that requires the workflow file itself closes
  this.
- **The job judges the base commit that its event names.** An approval that lands on the
  integration branch after the pull request was opened is seen only after the branch of the pull
  request is updated with the integration branch.
  When `approval_source` of the base's policy is `"candidate"`, an approval that the pull request
  itself carries is seen at once; an approval on the integration branch still needs the update.
- **On the pull request that adopts the tool, the job on `pull_request_target` does not run**, when
  the workflow file is not yet on the default branch. Land the workflow file first.

### Who can approve

An approval is an entry of `approvals.json` on the base, and adding an entry is free for the judge.
The `approver` of an entry is a text that the judge compares with `approvers`; it is no proof of
who wrote the entry. So whoever can merge into the base can approve a weaker model, in two pull
requests. Guard `.square2/` with a review rule of the host: an owners file with a required review
by the approvers, or a rule on that path.

When `approval_source` of the base's policy is `"candidate"`, the judge reads the entries from the
candidate, so an approval may come in the pull request that it approves, and whoever can merge can
approve in one pull request. The judge then no longer shows that the approval landed before the
change. It still reads `approvers` and `approval_source` from the base, so a pull request cannot
add its own approver or turn the option on for itself. The review rule of the host on `.square2/`
is then the only separation between the author and the approver.

### What `check` catches and the judge does not

The judge compares the model as data. It does not look whether the anchor line of a decision proof
is still there, or whether the fixtures of a guardrail still hold. A pull request that removes the
anchor line of a running guardrail passes the judge, and `check` then gives no verdict
(`[S2-MODEL]`, exit 2). A pull request that changes a fixture passes the judge too; `check` fails
its self-test (`[S2-SELFTEST]`, exit 2) only when the guardrail then no longer fires on its `bad`
tree or fires on its `good` tree. A fixture change after which both still hold passes both. Make
`check` a required check of every pull request beside the judge.

The job `check` of `square2-gate.yml` runs only when the repository variable `SQ2_GATE_ENABLED` is
`true`. A job that its condition skips satisfies a required check, so whoever can change the
variables of the repository can turn the check off without a pull request.

## The adoption rule

A base without `.square2/policy.json` has nothing to weaken: the judge exits 0 with
`[S2-ADOPTION]`, and the report says `adoption: true`. In the workflow, a base without that file
also has no tool to run: the job looks at the base commit first, prints one `[S2-ADOPTION]` line
and passes without running any tool, never the tool of the head. A base with an invalid model is
exit 2. Every change after the adoption is judged.

## The way back

A candidate that removes the model, or vendors an earlier copy of the tool, is an ordinary list of
changes with a digest. Going back is two pull requests with green checks: first the approval of
the digest that the judge prints for the revert, then the revert itself. The [guide](guide.md#go-back)
gives the steps.

## The advisory review

The review is advisory: its findings become issues, and it never fails a job or decides a merge.

| Where | Has | Does not have |
|---|---|---|
| gate `check` job | `contents: read` | an issues token, a secret |
| gate `publish` job | `issues: write` (in one step) | secrets |
| judge job | `contents: read` | a checkout of the head, a secret |
| review `prepare` | `contents: read`, `issues: read` | the model key |
| review `analyze` | the model key (`SQ2_AZURE_OPENAI_API_KEY`), `permissions: {}` | a checkout, `.git`, a GitHub token |
| review `publish` | `contents: read`, `issues: write`, `actions: read` | the model key |
| pre-push hook | the developer's machine | nothing that square² adds |

`analyze` runs `square2 review guard-env` first; it exits 1 when `GITHUB_TOKEN`, `GH_TOKEN` or
`ACTIONS_RUNTIME_TOKEN` is set. `review run` then starts codex with an allow-listed environment, a
fresh home directory, a read-only sandbox, and the extracted tree (no `.git`) as its working
directory.

Commit messages, code, comments and issue text can carry prompt injection. They reach the model
only as evidence, and nothing the model writes is trusted:

- The output is validated against `schemas/review.v1.json`, the stage rules and the caps. A finding
  must point to a changed line that the model was shown.
- Every published text is escaped as plain Markdown (no links, images, HTML, mentions, issue
  references or fences), and a text that looks like a secret is refused.
- Output that holds the model key, in any common encoding, stops the run before anything is
  written.
- In the trailer block of a commit message only the trailers that `trailers` of `review.json`
  allows reach the model; values that look like secrets are redacted.

The worst case is a misleading issue, which a person closes.

The state issue has one writer: the publish job of the review, one run at a time. It reads the
issue again right before it writes and never moves the last reviewed commit backward. The gate only
opens and updates finding issues and comments on the state issue.

## What the tool does not promise

- **Windows is untested.** The tool supports Linux and macOS.
- **The line of a failed git or tool outside `check` may hold its text.** The line of exit 2 of
  `judge`, of `impact`, of `replay` and of the other commands for a failed git or tool may hold the
  first line that the program printed. No report of `check` and no published issue holds such a
  line.
- **The review reads its settings from the tree that is checked out**, and the judge guards only
  `review.exclude` of `review.json`; the other review settings (reviewers, caps, price) can change
  without an approval. The review is advisory and never decides a merge.
- **`review.exclude` keeps the content of a file out of the review**, but its name still appears in
  the list of changed paths.
- **A file name reaches the review prompt and an issue body as it is**, also with a control
  character or a backtick. The prompt declares repository content as evidence, the answer is
  validated, and a published text passes the mention and link rules.
- **`review run` and `review guard-env` work on no repository**, so they run no tamper check of the
  vendored copy. `vendor` and `judge` skip the check of the work tree's lock too: `vendor` writes a
  new copy and lock, and `judge` compares the running copy with the lock of the base.
- **A hand edit of the vendored copy is found, a deliberate one is judged.** Every other command
  exits 2 with `[S2-VENDOR]` when the copy differs from `lock.json`. Someone who changes the copy
  and the lock together changes protected files, which the judge reports.
- **A replay runs programs of an old commit.** For lint, command and unit guardrails, the temporary
  worktree links the installed packages of the checkout, and the tool of that commit runs with the
  allow-listed environment and a time limit. Such a program can write through the links into the
  installed packages; no snapshot sees that. A link whose target lies outside the checkout is left
  out.
- **pnpm touches files while it lists the workspace**: it makes and removes probe files in the
  workspace, its home and the temporary directory. Nothing is left, so the write guard sees no
  change.
- **A child of a started program is not followed.** At its time limit, or on an interrupt during
  `check`, `selftest`, `baseline shrink`, `baseline grow`, `replay` or `vendor`, the tool stops the
  programs it started, not their children. Outside those commands an interrupt does not stop the
  started programs: they end by their time limit. A program that a started program starts itself
  (a build through `sh -c` or `pnpm`) keeps running after an interrupt that is sent to the process
  of the tool alone (`kill <pid>`); only a signal to the whole process group, as Ctrl-C in a
  terminal sends, reaches it. The write guard waits for the started programs, not for their
  children.
- **Two `vendor` runs at once in one checkout are not guarded.** A mixed result is reported by the
  tamper check, and a new `vendor` repairs it.
- **A regular expression of the architecture can be slow.** `reserved.pattern`, `prefix_pattern`
  and a generated-file header pattern run on file names and lines with the engine of the runtime.
  A hostile pattern can take a long time, but it cannot make a check pass: a run that does not end
  fails. The judge runs none of these expressions.
- **The judge needs git 2.40 or later.** An older git is `[S2-TOOL]`, exit 2.
- **The check and the review block nothing on the server by themselves.** A red gate run opens
  issues; it does not revert anything. Only a required status check blocks a merge, and the local
  hook can be skipped with `git push --no-verify`.
