# Decisions

The decisions that shape square². Each has an anchor line directly above its heading, so a
decision proof of a guardrail can point to it as `docs/decisions.md#<id>`. Each says what was
decided, why, and what was rejected.

<a id="layers-and-imports"></a>
## The source has layers, and imports go one way

**Decided.** The code under `src/` is split into layers. Each layer may import only the layers
below it:

| Layer | May import |
|---|---|
| `cli` | every layer |
| `review` (with `issues`) | `learn`, `kernel`, `checks`, `model`, `base` |
| `learn` | `kernel`, `checks`, `model`, `base` |
| `kernel` | `checks`, `model`, `base` |
| `checks` | `model`, `base` |
| `judge` | `model`, `base` |
| `model` | `base` |
| `base` | nothing |

An import is a `node:` module or a relative path. `src/api.mjs`, the public module, imports
`model` and `base` only.
A module of the tool loads code only by `import` or `export ... from`, never by `createRequire`,
`getBuiltinModule`, `process.binding`, `dlopen` or `Module._load`, except where a file names its
reason (the program text of a child process).

**Why.** The judge must be small enough to trust: it imports only `model` and `base`, so it holds
no check, no engine and nothing that starts a program of the checked repository. A layer that
imports upward drags code into places where it can do harm.

**Rejected.** A flat directory of modules: nothing would keep the judge free of check code.

<a id="zero-runtime-dependencies"></a>
## Zero runtime dependencies

**Decided.** The tool uses Node.js 22 and its built-in modules, nothing else. Development tools
(the type checker, the property-test library, the reference glob matcher) are development
dependencies only.

**Why.** The tool is vendored into a repository and runs before any install step, also as the
judge of a change. Every dependency would be code from outside inside that trusted base, and a
copy that needs an install cannot run where nothing is installed.

**Rejected.** A YAML parser, a glob library or a schema library at run time. The tool has its own
small schema validator and glob matcher, and its model is JSON.

<a id="one-process-runner"></a>
## One process runner

**Decided.** Every program that the tool starts (git, the engines, pnpm, uv, tsc, generators,
codex) goes through one function, `run` of `src/base/process.mjs`. It starts the program without a
shell, gives it an allow-listed environment, and ends it at its time limit: first SIGTERM, then
SIGKILL one second later.

**Why.** A token in the environment of the tool must never reach a program of the checked
repository. With one runner, that rule and the time limit hold in one place and are tested once.

**Rejected.** Each module calling `child_process` itself: every new call would be a new chance to
pass the whole environment or a shell.

<a id="one-glob-dialect"></a>
## One glob dialect

**Decided.** One matcher, in `src/base/glob.mjs`, for every glob of the model and of the command
line: `**` for whole segments, `*` and `?` inside a segment, classes in brackets with an optional
`+`, alternatives in braces, no backslash. A literal bracket is a class of one character. A glob
with more than three repeats in one segment, or more than three `**` segments, is refused, so that
matching stays fast. A test compares the matcher with a reference library on the grammar both
share.

**Why.** Two matchers give two answers for the same glob; a scope that means one thing to a check
and another to the judge is a hole.

**Rejected.** Passing globs to git as pathspecs (git knows neither braces nor repeated classes);
a second matcher in any other module.

<a id="judge-is-base-copy"></a>
## The judge is the base's copy of the tool

**Decided.** A change is judged by the tool that the base commit vendors. The judge workflow
extracts the vendored directory of the base with `git archive` and runs that copy. The copy checks
its own tree hash against `lock.json` of the base and stops with `[S2-VENDOR]` on a difference.

**Why.** A change that replaces the tool must not judge itself. With the base's copy, a pull
request that weakens the judge is judged by the judge it weakens.

**Rejected.** Running the tool of the head (the change would judge itself); downloading a copy at
run time (a network step and a second source of truth).

<a id="fixed-model-files"></a>
## The model is a few files with fixed names

**Decided.** The model is `.square2/policy.json`, `.square2/guardrails.json`,
`.square2/guardrails.generated.json`, `.square2/architecture.json` and `.square2/review.json`,
beside the evidence files. No file is discovered, and no setting names another file.

**Why.** The judge must find the model in a tree without running or trusting anything in it.

**Rejected.** One file (frequent edits of the architecture would collide with rare, protected edits
of the policy); many files behind a map of parts (the judge would have to follow candidate data to
find the model).

<a id="json-without-comments"></a>
## JSON in canonical form, without comments

**Decided.** Every fixed JSON file of the model and of the evidence is in one canonical form:
two-space indentation, LF line ends, a final newline, every key once. The model files are
`policy.json`, `guardrails.json`, `guardrails.generated.json`, `architecture.json` and
`review.json`; the evidence files are `baseline.json`, `exceptions.json` and `approvals.json`; the
lock and every replay report have the same form. Lists of records are sorted: the guardrails, the
exceptions, the approvals and the records of `architecture.json` by `id`, the entries of
`baseline.json` by `fingerprint`. A file in another form is `[S2-MODEL]`. What a comment would say
goes into the fields `law` and `why`. The ledger is JSON with one object on each line, and the
decisions and fixtures beside the model are files of any kind.

**Why.** One form means one text for one model: a key written twice cannot hide, and a diff shows
only real changes.

**Rejected.** YAML or JSON with comments: a second parser, and a format in which the same data has
many texts.

<a id="one-guardrail-record"></a>
## One record: the guardrail

**Decided.** Every rule is a guardrail record with an id, a kind, a state, a layer, a class, a
level, an owner, a `law` of one line and a proof. Kind `engine` runs one of seven engines, kind
`builtin` a check of the tool, and kind `external` is run by something else.

**Why.** One concept keeps the judge, the report and the enforcement block simple: each compares
or lists guardrails, and nothing else.

**Rejected.** Separate concepts for rules, build checks, edges and lifecycle records, each with its
own file and its own state.

<a id="five-states"></a>
## Five states in one field

**Decided.** `state` is `proposed`, `observe`, `enforce`, `demoted` or `retired`, ranked in the
order `retired`, `demoted`, `proposed`, `observe`, `enforce`. Only `observe` and `enforce` run. A
finding in `observe` is advisory and never changes the exit code.

**Why.** A new rule needs a step in which it reports and blocks nothing, so that its false positives
show before it fails a build. One field with a rank lets the judge tell a stronger state from a
weaker one.

**Rejected.** A separate switch that turns a rule on or off: two fields that can disagree.

<a id="two-proofs"></a>
## Every running guardrail has a proof

**Decided.** A guardrail in `observe` or `enforce` has a proof, and no setting turns this off.
Either proof is enough: a failure (a commit and a replay report that shows the guardrail fires on
that commit and not on its first parent) or a decision (an anchor line in a tracked file). An
engine guardrail also has fixtures on which it must fire and must not fire.

**Why.** A law must be real: it catches the defect it was made for, or it rests on a written
decision. The fixtures show that its check still fires.

**Rejected.** An optional proof: rules without a reason pile up and nobody dares to remove them.

<a id="one-pipeline"></a>
## One pipeline in one process

**Decided.** `check` loads the model, plans the guardrails, runs the checks, classifies the findings
and reports, in one process. The checks run at the same time, bounded by the number of processors,
and the output is sorted. Before they start, the prepare commands of the registries run one after
the other (in the order of `after`, then by id), so a check that reads what a prepare command builds
gives the same verdict on a fresh checkout as on one that holds an earlier build; a prepare command
that fails or is stopped by its time limit ends the run with `[S2-TOOL]` (exit 2) before the
self-test, for the same reason. `selftest` runs the same prepare phase first; both run it whenever the
model has `ARCH-REGISTRY` in `observe` or `enforce`, whatever `--only` selects.

**Why.** One process gives one verdict and one report, and running the checks together saves the
time that one-after-another costs.

**Rejected.** Several tools that start each other through scripts.

<a id="shrink-only-baseline"></a>
## The baseline only shrinks

**Decided.** A baseline entry that lists more findings than the tree has fails `check` with
`[S2-BASELINE-STALE]`. `baseline shrink` only removes or lowers entries. `baseline grow` needs an
approval record, and the judge asks for an approval of the grown entry.

**Why.** Old findings can become fewer, never more. A stale entry would let a fixed problem come
back unseen.

**Rejected.** Warning on a stale entry; regenerating the whole baseline in one command.

<a id="one-ratchet-in-the-judge"></a>
## One ratchet, and it is the judge

**Decided.** Only `judge` compares the model and the evidence with a base. `check` reads no
baseline, exception or approval of another commit; its one check that reads the base commit is the
reserved-file check of an entry with `append_only`, which compares the files of that directory
with the base.

**Why.** One code path compares with a base, and it is not the code of the change.

**Rejected.** A second ratchet inside `check`: it would compare with data that the change itself
can edit.

<a id="judge-reads-data"></a>
## The judge reads two trees as data

**Decided.** `judge --base <rev> [--head <rev>]` reads git objects only: no checkout, no hook, no
program of the candidate. The candidate is the result of merging the head into the base. The
schema marks for each field which direction is weaker; a field without a mark needs an approval
for any change. Each change is printed with one digest, and an entry of the base's
`approvals.json` with that digest, by an approver of the base's policy, admits the changes. A
repository may opt in with `"approval_source": "candidate"` in the base's policy: then the judge
reads the entries from the candidate, so an approval may come in the change that it approves. The
default stays `"base"`. The approvers and `approval_source` are always read from the base, the
digest is the same, and the judge still reads data only.

**Why.** A change must not weaken the checks that judge it, and judging it must not run it. The
merge result catches a branch that passes against an old base and lands a weaker state. The
option exists for a repository where many pull requests are open in parallel on one integration
branch: there an approval at the base costs a second pull request for each change, and it is void
when the base moves under it and the digest changes. With `"candidate"`, the judge no longer
shows that the approval landed before the change; the review rule of the host on `.square2/` is
the separation.

**Rejected.** Judging the head alone; approvals that live in the change itself as the default; an
approver or an `approval_source` that the change itself sets.

<a id="adoption"></a>
## Adoption and the way back

**Decided.** A base without `.square2/policy.json` has nothing to weaken: the judge passes with
`[S2-ADOPTION]`. A candidate that removes the model is an ordinary list of changes with a digest.

**Why.** The first model must be able to land, and leaving must be possible with green checks: the
approval of the printed digest lands first, then the removal.

**Rejected.** Requiring that no ancestor ever had a model: removing a model already needs an
approval, so a walk through the history guards nothing.

<a id="format-change-in-two-steps"></a>
## A new model format takes two changes

**Decided.** `schema_version` rises by exactly one. A tool that reads both versions lands first,
then the data in the new format. A base tool that cannot read the candidate's model stops with
`[S2-JUDGE]`.

**Why.** The base's copy judges the change, so it must be able to read it.

**Rejected.** A format change in one step: no copy could judge it.

<a id="restricted-environment"></a>
## Started programs get a restricted environment

**Decided.** A started program receives only an allow-listed part of the environment. A name that
looks like a token, a secret or a key, and every name that starts with `GITHUB_`, `GH_`, `ACTIONS_`
or `SQ2_`, never passes. A workspace tool that only lists members runs offline, with an empty store
and without the hooks of the repository.

**Why.** The checked repository is untrusted code; its linters and generators run with what they
need and no more.

**Rejected.** A deny list alone: a new secret name would pass.

<a id="declared-environment"></a>
## The model names the variables that the repository's programs need

**Decided.** `policy.env` lists exact names of environment variables that the programs which run
the code of the repository (engines, the units check with pnpm, uv and tsc, prepare and generator
commands, journey commands of `impact --run`) receive besides the allow-list. A name that the
denied pattern matches is `[S2-MODEL]`, and the denied pattern is applied last, so such a variable
never reaches a program whatever the model says. A fixed list of names known to carry or point to
credentials, or to change how the tools load code, trust certificates or read their configuration
(`LD_*`, `DYLD_*`, `GIT_*`, the settings of package managers `PNPM_CONFIG_*`, `NPM_CONFIG_*`,
`YARN_*` and `COREPACK_*`, `OPENSSL_*`, the loaders and options of shells, Python, Node, Java, Perl
and Ruby, the certificate files of Node, OpenSSL, requests and curl, `PREFIX`, `DESTDIR`, credential
pointers such as `NETRC`, `KUBECONFIG` and `MYSQL_PWD`, and the words `API_KEY`, `ACCESS_KEY`,
`PRIVATE`, `AUTH`, `COOKIE`, `BEARER`) is `[S2-MODEL]` as well, as a declared name only: the run-time
rules stay as they are. The list is not complete and cannot be; the gate is the approval at the
base, and an approver treats every declared name as visible to the checked code. Adding a name needs an approval; removing one does not.

**Why.** A test runner needs settings of its CI, such as its worker count; a runner that dropped
them started one worker per processor and failed. The repository knows which names its programs
read, so the model names them, in the place the judge guards. Exact names keep the list reviewable:
a prefix or a pattern would admit names that nobody read. A denied name can never pass because the
checked code is untrusted: a token must not reach it even through a reviewed model. The names that
load code or pick credentials are refused for the same reason: the values come from the caller's
environment (a CI job, or a person who runs an unmerged branch), so one approved line would hand
the checked code a credential or change what runs; a setting of pnpm, for example, can set
`NODE_OPTIONS` for every script, the one variable that the denied pattern keeps from every program.
A fixed list only catches the names someone thought of, so it backs the approval and does not
replace it.

**Rejected.** Passing the whole environment, as the old tool did; prefixes and patterns.

<a id="check-never-writes"></a>
## Check never writes

**Decided.** `check` takes a status snapshot of the work tree before and after it runs the checks.
A changed tracked or unignored path is `[S2-WROTE]`, exit 2. Registries are generated into a
temporary directory and compared there.

**Why.** A check that changes the tree can hide what it was meant to find.

**Rejected.** Trusting each engine to be read-only.

<a id="fixtures-in-a-view"></a>
## A linter without standard input lints its fixtures in a view of the repository

**Decided.** The `oxlint` engine lints the files of a fixture tree in a temporary directory that
stands for the repository: each fixture file lies at a path inside the scope of the guardrail,
every other entry on the way to it is a symbolic link to the entry of the repository, and Oxlint
gets the configuration by its path in that directory. The directory is removed when the check
ends. The `eslint` engine reads a fixture file from standard input under such a path instead.

**Why.** Oxlint reads no standard input, and it matches the globs of `overrides` and resolves
`extends` and plugins from the path of the configuration as it is given. In the view a fixture file
gets the rules that a file at its path in the repository gets, so a rule that the configuration
turns off there fails the self-test, and nothing is written into the repository.

**Rejected.** Writing the fixture into the work tree; linting it where it lies, where the overrides
of paths do not apply; a temporary configuration that extends the repository's, because Oxlint
reads `env` and `ignorePatterns` only from the configuration it is given; the language server of
Oxlint, which needs a conversation instead of one start.

<a id="one-report"></a>
## One report, one line for each finding

**Decided.** A finding is one line `[ID] path[:line] message — Instead: fix`, sorted. The report is
written only with `--report` (where the option names it) and with `--cache-report` (under the git
directory), in canonical JSON that matches `schemas/report.v2.json`. The same
tree, base and tool give the same lines and the same report.

**Why.** An agent and a person read the fix where they read the problem, and a deterministic
output can be compared byte for byte.

**Rejected.** A report written by default (a file in the tree that nobody asked for); SARIF as the
report format (code scanning is not on every plan).

<a id="strict-arguments"></a>
## Strict arguments

**Decided.** An unknown option, an option given twice, an argument too many and `--` are
`[S2-USAGE]`, exit 2, and the command does nothing else. The one option that may be given more than
once is `--files` of `impact`, which takes one or more paths each time. A value is never empty and
never starts with a dash.

**Why.** A mistyped option that is ignored gives a verdict on something else than what was asked.

**Rejected.** Lenient parsing that skips what it does not know.

<a id="public-module"></a>
## A public module of five functions

**Decided.** `src/api.mjs` exports exactly `loadModel`, `matchGlob`, `matchAny`, `fingerprint` and
`globToRegExp`. `globToRegExp(glob)` gives a regular expression, anchored (`^` and `$`) and without
flags, that matches the same repository paths as `matchGlob` and throws on a glob that is not valid;
each call gives its own frozen expression, so a change by one consumer reaches no other. Its `source` is
the text that a tool taking regular expressions needs, such as the `path` of a dependency-cruiser
rule.
Everything else a consumer needs comes from the command line: `impact --json`, `explain --json` and
the report of `judge`.

**Why.** Each exported name is a promise that later versions must keep. The fifth exists because a
consumer that hands globs of the model to a tool taking regular expressions would otherwise keep its
own translation of globs, which drifts from the one dialect.

**Rejected.** No module at all (a consumer script would copy the glob matcher); many exported
names.

<a id="enforcement-block"></a>
## The enforcement block lists the laws

**Decided.** `generate` writes into one tracked file a table of every guardrail in `enforce` and
`observe`, with its law and the command that checks it. With `ARCH-SYNC` in `enforce`, `check`
fails when the table is stale; in `observe` it prints an advisory line.

**Why.** The file that an agent reads first lists the laws that the check holds it to, and the
check keeps that list true.

**Rejected.** A hand-written list of rules that drifts from the model.

<a id="review-is-advisory"></a>
## The review is advisory

**Decided.** The review by a model of another family reads the new commits, and its findings
become issues. It never fails a job and never decides a merge. The step that calls the model has
no GitHub token and no checkout.

**Why.** A model can be wrong and can be misled by the text it reads; its worst case must be a
misleading issue, not a blocked or a broken branch.

**Rejected.** A blocking review; a review step that holds a write token.

<a id="one-defect-ledger"></a>
## One record of a defect

**Decided.** A defect is a line of `.square2/ledger/defects.jsonl`: the commit that introduced it,
the commit that fixed it, the layer that should catch it and what caught it. A catch by a gate
guardrail counts only with a replay report.

**Why.** One record gives one count of recall for each layer, and a replay shows that a catch is
real.

**Rejected.** Recording defects as issues or labels.

<a id="platforms"></a>
## Linux and macOS

**Decided.** The tool supports Linux and macOS. Model and generated files are compared byte for
byte with LF line ends. Windows is untested.

**Why.** The byte comparison, the file modes and the shell hook assume a POSIX system.

**Rejected.** Claiming Windows support without a test on it.
