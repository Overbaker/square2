# Reference

This page lists what square² reads, what it runs and what it prints. For the steps of a task, see
the [guide](guide.md). For the reasons behind the rules, see the [trust model](trust-model.md) and
the [decisions](decisions.md).

Every command is run as `node <vendored_path>/bin/square2.mjs <command>`, for example
`node tools/square2/bin/square2.mjs check`. This page writes `square2 <command>` for short.

## The files of the model

All files of the model live in `.square2/` at the top level of the work tree. The names are fixed:
the tool reads no other file as model data, and it looks for no file elsewhere.

| File | Required | Holds | Written by |
|---|---|---|---|
| `.square2/policy.json` | yes | the policy: branch, approvers, protected paths, engines, the vendored path | a person |
| `.square2/guardrails.json` | yes | every hand-written guardrail | a person |
| `.square2/guardrails.generated.json` | no | guardrails that a registry generator writes | a generator |
| `.square2/architecture.json` | no | workspaces, layers, units, zones, edges, stores, registries, reserved files, journeys, owners, generated-file markers | a person |
| `.square2/review.json` | no | the settings of the advisory review and of issue publishing | a person |
| `.square2/baseline.json` | no | the findings that existed before, as fingerprints with counts | `square2 baseline shrink` and `square2 baseline grow` |
| `.square2/exceptions.json` | no | findings that are allowed for a time | a person |
| `.square2/approvals.json` | no | approvals of a weaker model | an approver |
| `.square2/lock.json` | when vendored | the version, commit and tree hash of the vendored tool | `square2 vendor` |
| `.square2/ledger/defects.jsonl` | no | the defect ledger, one JSON object for each line | a person |
| `.square2/replay/<id>.json` | no | the replay report that a failure proof names | `square2 replay --out` |
| `.square2/fixtures/<id>/bad/` and `good/` | for a running engine guardrail | the trees on which a guardrail must fire and must not fire | a person |

Rules for every file:

- **JSON in canonical form.** Two-space indentation, LF line ends, one final newline, every key
  once. The lists `guardrails`, `approvals` and `exceptions` and the records of `architecture.json`
  are sorted by `id`; the list `entries` of `baseline.json` is sorted by `fingerprint`. The free
  data of a check's `options` and of an edge's `extension` keeps its order. A file in any other
  form, a file with a comment, a key that the schema does not know, and a document nested deeper
  than 64 levels are `[S2-MODEL]`. The same form holds for the lock and for every replay report.
- **Tracked or at least not ignored.** In the work tree a model file counts only when git lists it
  as a regular file that is not ignored. A fixture directory counts only when it holds such a file.
  The file of a decision proof and a replay report must be tracked.
- **One schema.** `schemas/model.v2.json` describes `policy.json`, `guardrails.json`,
  `guardrails.generated.json`, `architecture.json`, `review.json` and `lock.json`.
  `schemas/baseline.v2.json`, `schemas/exceptions.v2.json` and `schemas/approvals.v2.json` describe
  the evidence, and `schemas/ledger-line.v1.json` one line of the ledger.

The column "Judge" below says which change of a key the judge lets pass without an approval. The
words are the `x-policy` marks of the schema, and a few rules of the judge for keys without a mark:

| Judge | A change passes without an approval when |
|---|---|
| description | always: the text explains, it does not constrain |
| coverage | every entry of the old list is still covered by the new one: a glob by an equal glob, by `**`, by a literal directory followed by `/**`, or by a glob without braces and classes that matches the old literal path; another value by an equal value |
| permissions | the same in the other direction: every entry of the new list is covered by the old one |
| minimum | the number does not fall, and a truth value does not go from `true` to `false` (a missing value counts as 0) |
| maximum | the number does not rise (a missing value counts as no limit) |
| ordered | never: any change of the list, also of its order |
| fixed-records | never for the set of records: a record added or removed (by `id`) needs an approval; the fields of a record on both sides follow their own marks |
| fixed-map | never: any change of a key or of a value |
| by-kind | the records are compared by `kind`: removing one needs an approval, adding one is free; their fields follow their own marks |
| added-obligation | the value is set where there was none; a changed or removed value needs an approval |
| active | the new value is `active` |
| fresh-inputs | the new value is `out`, or the key is absent |
| by id | the records are compared by `id`: adding one is free, removing one needs an approval; their fields follow their own marks |
| by field | each field follows its own mark |
| rank | the state does not move to a lower rank (see "States") |
| first proof free | a proof is set where there was none; a changed or removed proof needs an approval |
| (none) | never: any change needs an approval |

`$schema`, `schema_version` and the order of keys never count as a change. The evidence files are
compared by their own rules (see "`baseline.json`", "`exceptions.json`" and "`approvals.json`").

## Model files

The tables of this section name every key of each object of the schemas. "Required" is "yes" for a
key that the schema always requires; a key that only some cases require says which.

### `policy.json`

<!-- keys: model.v2.json#/$defs/policy -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `$schema` | no | description | a path or link to the schema for an editor; the tool does not read it |
| `schema_version` | yes | | `2` |
| `branch` | yes | (none) | the integration branch; `square2 get branch` prints it |
| `approvers` | yes | permissions | logins whose approval admits a weaker model; the judge reads them from the base |
| `approval_source` | no | (none) | where the judge reads the entries of `approvals.json`: `"base"` (the default) reads them from the base only; `"candidate"` reads them from the candidate, so an approval may come in the change that it approves; the judge always reads this key and `approvers` from the base |
| `protected` | yes | coverage | globs of paths that the judge compares by git object; a change of such a path needs an approval |
| `watched` | no | coverage | values inside tracked JSON files, written `<path>#<JSON pointer>`, for example `package.json#/scripts/test` |
| `max_exception_ttl_days` | yes | maximum | the longest time an exception may live, in days |
| `generated` | no | permissions | globs that no engine reads and that the review skips |
| `engines` | no | by field | settings for each engine, keyed by the engine name (see the next table) |
| `env` | no | permissions | exact names of environment variables (at most 32, each `^[A-Za-z_][A-Za-z0-9_]*$`) that the programs which run the code of the repository receive besides the allowed names below; a name that a "never passes" rule matches, or one of a fixed list of names known to carry credentials or to change how the tools load code, trust certificates or read their configuration (see the environment of started programs; the list is not complete, the approval at the base is the gate), is `[S2-MODEL]`; it needs 0.2.1 at the base; an added name needs an approval, a removed one none |
| `vendored_path` | yes | (none) | the directory of the vendored copy, or `null` in a repository that holds the tool itself |
| `anchors` | no | permissions | globs of the tracked files that a decision proof may point into |
| `commands` | no | by field | the texts that a diagnostic prints as the fix (see below) |
| `enforcement_file` | no | (none) | a tracked file whose enforcement block lists the laws; default `null` |

An entry of `engines`:

<!-- keys: model.v2.json#/$defs/policy/properties/engines/additionalProperties -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `config` | no | (none) | the path of the engine's configuration file; the judge protects it and everything below it |
| `command` | no | ordered | the command that starts the engine, as a list (used by `ruff`) |

`commands`:

<!-- keys: model.v2.json#/$defs/policy/properties/commands -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `check` | yes | description | default `square2 check` |
| `generate` | yes | description | default `square2 generate` |

### `guardrails.json` and `guardrails.generated.json`

<!-- keys: model.v2.json#/$defs/guardrails -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `$schema` | no | description | a path or link to the schema for an editor |
| `schema_version` | yes | | `2` |
| `guardrails` | yes | by id | the list of guardrail records, sorted by `id`; a record may move between the two files |

A guardrail record:

<!-- keys: model.v2.json#/$defs/guardrail -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | words of letters and digits joined by `-`, for example `APP-NO-CONSOLE`; unique over both files; the prefix `ARCH-` belongs to kind `builtin` |
| `kind` | yes | (none) | `engine`, `builtin` or `external` (see "Kinds") |
| `state` | yes | rank | `proposed`, `observe`, `enforce`, `demoted` or `retired` (see "States") |
| `layer` | yes | (none) | `author`, `gate`, `tests`, `review` or `human`; kind `engine` and `builtin` are in `gate` |
| `class` | yes | (none) | `invariant` or `crutch` |
| `level` | yes | (none) | a whole number from 1 to 4 |
| `owner` | yes | description | who answers for the guardrail |
| `law` | yes | description | one line: what must hold |
| `proof` | yes | first proof free | `null`, a failure proof or a decision proof; not `null` in `observe` and `enforce` |
| `check` | kind `external`; kind `engine` in `observe` or `enforce` | by field | what runs the guardrail; kind `builtin` has none |
| `scope` | kind `engine` in `observe` or `enforce` | coverage | globs of the files that it reads |
| `exclude` | no, kind `engine` only | permissions | globs of the files that it leaves out |
| `instead` | kind `engine` in `observe` or `enforce` | description | one line: what to do instead |
| `require_reason` | no, engine `suppressions` only | (none) | `true`: report only a suppression without a reason |
| `retire_when` | no | description | a text |
| `retire_only_when` | no | description | a text |
| `compensates_for` | no | description | a text |
| `measure` | no | description | a text |
| `note` | no | description | a text |

A proof, of kind `failure` or `decision`:

<!-- keys: model.v2.json#/$defs/failure_proof model.v2.json#/$defs/decision_proof -->
| Key | Required | Meaning |
|---|---|---|
| `kind` | yes | `failure` or `decision` |
| `commit` | failure | a commit of 7 to 64 hex digits that resolves in the history of HEAD |
| `replay` | failure | the path of a tracked replay report that shows the guardrail fires on that commit and not on its first parent |
| `anchor` | decision | `<file>#<id>`: the file is tracked, matches a glob of `anchors`, and holds the line `<a id="<id>"></a>` at the first column, outside a fenced code block |

Only a fence at the top level of the file counts for the anchor rule: at most three spaces before
its run of backticks or tildes. Markdown is not parsed further.

A check, of an engine or of an external runner:

<!-- keys: model.v2.json#/$defs/engine_check model.v2.json#/$defs/external_check -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `engine` | kind `engine` | (none) | one of `command`, `depcruise`, `eslint`, `oxlint`, `pattern`, `ruff`, `suppressions` |
| `options` | no | (none) | the options of the engine (see "Engines") |
| `external` | kind `external` | (none) | what runs it: `test`, `type`, `review`, `process`, `prose` or `build` |
| `command` | no | description | kind `external`: one line, the command that runs it; the enforcement block shows it |

### `architecture.json`

<!-- keys: model.v2.json#/$defs/architecture -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `$schema` | no | description | a path or link to the schema for an editor |
| `schema_version` | yes | | `2` |
| `workspaces` | yes | by id | where units are discovered |
| `layers` | yes | by id | at least one layer |
| `units` | yes | by id | at least one unit |
| `zones` | yes | fixed-records | named parts of a unit |
| `edges` | yes | by field | the import edges and their provenance |
| `stores` | yes | by id | data stores, their owners and writers |
| `registries` | yes | by id | tracked outputs that a generator makes |
| `reserved` | yes | by id | file names with a fixed meaning in a fixed directory |
| `journeys` | yes | by field | where the journey files are |
| `owners` | yes | by id | who reviews which paths |
| `generated_marker` | yes | by field | how a generated file and a marked block are recognised |

Every record below has `why` (why it exists) and says where it comes from: `decided_by` (an anchor
`<file>#<id>` as in a decision proof), or `failure_commit` (the commit of the defect that the record
was made against: 7 to 64 lower-case hex digits that name an ancestor of `HEAD`, so the check needs the full
history), or both. A record without either is not valid.

A workspace:

<!-- keys: model.v2.json#/$defs/workspace -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `kind` | yes | (none) | `pnpm`, `uv`, `tsconfig` or `directories` |
| `dir` | `pnpm`, `uv` | (none) | the workspace directory, `.` for the top |
| `file` | `tsconfig` | (none) | the solution configuration that `tsc` reads |
| `glob` | `directories` | (none) | the directory glob |
| `root` | `pnpm`, `uv` | (none) | `aggregator` or `unit`: whether the workspace directory is itself a unit |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

A layer:

<!-- keys: model.v2.json#/$defs/layer -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `may_import` | yes | permissions | the ids of the layers it may import |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

A unit:

<!-- keys: model.v2.json#/$defs/unit -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `path` | yes | (none) | its directory |
| `kind` | yes | (none) | `app`, `area`, `package`, `python-app`, `python-package`, `tool` or `vendored` |
| `layer` | yes | (none) | the id of its layer |
| `language` | yes | (none) | `js`, `ts`, `py`, `mixed` or `none` |
| `runtime` | yes | description | the runtime that owns its code, or `shared` |
| `member_of` | no | coverage | the ids of the workspaces that list it |
| `entrypoints` | no | fixed-map | the keys that its package `exports` must have, each with a zone id |
| `tests` | no | coverage | globs of its test files outside its directory |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

A zone:

<!-- keys: model.v2.json#/$defs/zone -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `unit` | yes | (none) | the id of its unit |
| `role` | yes | (none) | `adapter`, `composition-root`, `entry`, `feature`, `generated`, `migration`, `port`, `routing`, `telemetry`, `test` or `vendored` |
| `paths` | yes | permissions | its globs |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

The edges:

<!-- keys: model.v2.json#/$defs/edges -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `source` | yes | (none) | the file from which the edges are generated |
| `forbid` | yes | by id | the forbidden edges (see the next table); the `id` of each is a guardrail id |
| `observe` | no | by id | edges that are only observed |
| `owner` | no | (none) | who answers for the edges |
| `why` | yes | description | why they exist |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

An edge of `forbid` or `observe`:

<!-- keys: model.v2.json#/$defs/edge -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | its id |
| `extension` | no | (none) | data that the registry that reads the edge checks |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

A store:

<!-- keys: model.v2.json#/$defs/store -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `kind` | yes | (none) | `postgres`, `sqlite-file`, `blob` or `search-index` |
| `owner` | yes | by field | the owning unit and file (see the next table) |
| `schema` | yes | permissions | globs of the files that hold its schema |
| `writers` | yes | permissions | the ids of the zones that open or write it |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

The `owner` of a store:

<!-- keys: model.v2.json#/$defs/store/properties/owner -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `unit` | yes | (none) | the id of the owning unit |
| `file` | yes | (none) | the file that owns the store |

A registry:

<!-- keys: model.v2.json#/$defs/registry -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `sources` | yes | coverage | globs of every input that decides the bytes of the outputs |
| `prepare` | no | ordered | a command run in the checkout before the generator; it may write ignored paths only, and it may not name `{out}` (`[S2-MODEL]`), because it runs before any output directory exists; when the model has `ARCH-REGISTRY` in `observe` or `enforce`, `check` and `selftest` run the prepare commands of all registries once, whatever `--only` selects, one after the other in the order of `after` and then by id, before the self-test and any other check starts; the first one that fails or is stopped by its time limit ends the run: no later prepare command, no self-test and no check runs, and the run gives `[S2-TOOL]` (exit 2), because checks may read its output |
| `generator` | yes | by field | the generator (see the next table) |
| `outputs` | yes | coverage | globs of the tracked outputs |
| `after` | no | coverage | the ids of the registries whose outputs it reads; they run first |
| `inputs` | when `after` is given | fresh-inputs | where it reads those outputs: `out` (below `{out}`) or `checkout` |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

The `generator` of a registry:

<!-- keys: model.v2.json#/$defs/registry/properties/generator -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `argv` | yes | ordered | the command; it must contain `{out}` |
| `timeout_s` | no | (none) | its time limit in seconds, 1 to 3600 |

A reserved entry:

<!-- keys: model.v2.json#/$defs/reserved -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `dir` | yes | (none) | the directory |
| `pattern` | yes | (none) | a regular expression for a file name in `dir` |
| `exclude` | no | permissions | names that discovery leaves out |
| `feeds` | yes | description | what reads the files |
| `prefix_pattern` | no | (none) | a regular expression for the prefix; default `pattern` |
| `unique_prefix` | when `append_only` is `true` | added-obligation | the capture group whose value must be unique |
| `strict` | no | minimum | every file of `dir` must match or be excluded |
| `append_only` | no | minimum | every file of the base keeps its path and bytes, and every new prefix is higher than the highest of the base |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

The journeys:

<!-- keys: model.v2.json#/$defs/journeys -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `dir` | yes | (none) | the directory of the journey files |
| `pattern` | yes | (none) | the glob of a journey file in it |
| `status` | yes | active | `planned` (the directory may not exist yet) or `active` |
| `test_files` | no | coverage | globs of the test files of the repository |
| `hermetic_tests` | no | by field: coverage for each script | for each hermetic package script, the globs of the test files it runs |
| `why` | yes | description | why they exist |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

An owner:

<!-- keys: model.v2.json#/$defs/owner -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `id` | yes | (none) | a lower-case id |
| `who` | yes | (none) | a person, a team or a role |
| `review_required` | yes | coverage | globs of the paths whose change this owner reviews |
| `why` | yes | description | why it exists |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

The generated-file markers:

<!-- keys: model.v2.json#/$defs/generated_marker -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `lines` | yes | minimum | how many leading lines are scanned for a header, 1 to 50 |
| `patterns` | yes | by-kind | header patterns (see the next table) |
| `names` | yes | coverage | globs of the paths of files that are generated by their name, matched against the whole path in the repository, for example `**/*.generated.ts` |
| `prospective` | no | permissions | globs of `files` and `names` that may match no file yet |
| `exclude` | yes | permissions | globs of files that are not scanned for headers or block markers |
| `block_begin` | yes | (none) | the text of a begin marker line |
| `block_end` | yes | (none) | the text of an end marker line |
| `why` | yes | description | why they exist |
| `decided_by` | unless a commit is given | added-obligation | the anchor of the decision |
| `failure_commit` | unless `decided_by` is given | added-obligation | the commit of the defect that the record was made against |

A header pattern:

<!-- keys: model.v2.json#/$defs/generated_marker/properties/patterns/items -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `kind` | yes | (none) | a name of the comment syntax |
| `files` | yes | coverage | globs of the files that use it |
| `regex` | yes | (none) | a leading line that matches (without case) marks the file as generated |

### `review.json`

<!-- keys: model.v2.json#/$defs/review -->
| Key | Required | Judge | Meaning |
|---|---|---|---|
| `$schema` | no | description | a path or link to the schema for an editor |
| `schema_version` | yes | | `2` |
| `language` | no | description | `en`, `zh` or `auto` |
| `notify` | no | description | logins mentioned once in each run digest |
| `max_new_issues_per_run` | no | description | the cap on new issues of one run |
| `reviewers` | no | description | the reviewers, primary first (see the next table) |
| `risk_paths` | no | description | globs; groups that touch them are reviewed first |
| `exclude` | no | permissions | globs that the review never reads |
| `max_findings` | no | description | the most findings of one run |
| `max_input_tokens` | no | description | the input budget of one run |
| `max_calls_per_run` | no | description | the most model calls of one run |
| `skip_note` | no | description | `true`: a note on the state issue when nothing fits the input budget |
| `triage_patterns` | no | description | texts that mark a change for a closer review |
| `price` | no | description | the price per million tokens (see below) |
| `budget` | no | description | `false`, or the minutes budget (see below) |
| `trailers` | no | description | commit trailers that the review keeps (see below) |

The keys of `reviewers`, `price`, `budget` and `trailers` change freely, because their parent key
has the mark `description`.

A reviewer:

<!-- keys: model.v2.json#/$defs/review/properties/reviewers/items -->
| Key | Required | Meaning |
|---|---|---|
| `family` | yes | the model family, for example `openai` |
| `provider` | no | for example `azure` |
| `model` | yes | the deployment name |

`price`:

<!-- keys: model.v2.json#/$defs/review/properties/price -->
| Key | Required | Meaning |
|---|---|---|
| `input` | yes | a number |
| `cached` | yes | a number |
| `output` | yes | a number |
| `currency` | no | a text |

`budget`, when it is not `false`:

<!-- keys: model.v2.json#/$defs/review/properties/budget/anyOf/1 -->
| Key | Required | Meaning |
|---|---|---|
| `monthly_minutes` | no | the minutes of one month |
| `workflows` | no | the workflow files that count |
| `jobs` | no | for a workflow whose jobs run at once, how many |

`trailers`:

<!-- keys: model.v2.json#/$defs/review/properties/trailers -->
| Key | Required | Meaning |
|---|---|---|
| `author` | no | trailers that name the writers (default `Co-Authored-By`) |
| `change_id` | no | trailers that join commits into one review group |
| `provenance` | no | further trailers kept in the commit messages that the review reads |

### `lock.json`

The judge compares `lock.json` as a protected file, by git object.

<!-- keys: model.v2.json#/$defs/lock -->
| Key | Required | Meaning |
|---|---|---|
| `version` | yes | the version of the vendored tool |
| `commit` | yes | the commit it was copied from |
| `tree_sha256` | yes | the hash of the vendored tree |

### `baseline.json`

A new fingerprint or a higher count needs an approval; a removed entry or a lower count is free.

<!-- keys: baseline.v2.json# -->
| Key | Required | Meaning |
|---|---|---|
| `$schema` | no | a path or link to the schema for an editor |
| `schema_version` | yes | `2` |
| `entries` | yes | the list, sorted by `fingerprint` |

An entry:

<!-- keys: baseline.v2.json#/properties/entries/items -->
| Key | Required | Meaning |
|---|---|---|
| `fingerprint` | yes | `sha256(guardrail NUL path NUL subject)`, 64 hex digits |
| `guardrail` | yes | the guardrail id |
| `path` | yes | the path of the finding, or `.` for the whole repository |
| `subject` | yes | the stable text of the finding |
| `count` | yes | how many findings with this fingerprint the baseline accepts |

### `exceptions.json`

A new exception, a wider scope, another guardrail, a later expiry, and a changed or removed
fingerprint need an approval. A removed exception is free, and so is a fingerprint added to an
exception that had none: it makes the exception narrower.

<!-- keys: exceptions.v2.json# -->
| Key | Required | Meaning |
|---|---|---|
| `$schema` | no | a path or link to the schema for an editor |
| `schema_version` | yes | `2` |
| `exceptions` | yes | the list, sorted by `id` |

An exception:

<!-- keys: exceptions.v2.json#/properties/exceptions/items -->
| Key | Required | Meaning |
|---|---|---|
| `id` | yes | a name of the exception |
| `guardrail` | yes | the id of a guardrail in `enforce` |
| `scope` | yes | a path or a narrow glob; a glob of wildcards alone is refused |
| `fingerprint` | no | limits the exception to one finding |
| `reason` | yes | why |
| `owner` | yes | who answers for it |
| `adr` | yes | where the decision is written |
| `created_at` | yes | `YYYY-MM-DD`, not after the run date |
| `expires_at` | yes | `YYYY-MM-DD`, at most `max_exception_ttl_days` after `created_at`; the exception lives to the end of that day in UTC |
| `renews` | no | the id of the exception that it renews |

### `approvals.json`

Adding an approval is free. An approval counts only when its `approver` is a login of `approvers`
of the base's policy, and when it is on the base. When `approval_source` of the base's policy is
`"candidate"`, the judge reads the entries from the candidate instead: an entry that the change
itself adds counts, and so does an entry that is already on the base, because the candidate holds
it too. A change cannot add its own approver: `approvers` and `approval_source` come from the base,
and a change of either needs an approval. Two cases follow from `"candidate"`: a change that
removes the model has no candidate entries, so the entries of the base count for it; and an entry
of `watched` inside `.square2/approvals.json` is not compared, because the approval of the change
is written there and must not move the digest that it names.

<!-- keys: approvals.v2.json# -->
| Key | Required | Meaning |
|---|---|---|
| `$schema` | no | a path or link to the schema for an editor |
| `schema_version` | yes | `2` |
| `approvals` | yes | the list, sorted by `id` |

An approval:

<!-- keys: approvals.v2.json#/properties/approvals/items -->
| Key | Required | Meaning |
|---|---|---|
| `id` | yes | a name; `baseline grow --approval <id>` cites it |
| `approver` | yes | a login of `approvers` |
| `date` | yes | `YYYY-MM-DD` |
| `reason` | yes | why the weaker state is accepted |
| `adr` | yes | where the decision is written |
| `policy_digest` | no | the digest that the judge printed; the entry admits exactly that list of changes |

### A line of the ledger

<!-- keys: ledger-line.v1.json# -->
| Key | Required | Meaning |
|---|---|---|
| `id` | yes | a whole number, unique |
| `introducing` | yes | the first commit whose tree has the defect |
| `fix` | yes | the commit that fixed it; it descends from `introducing` |
| `class` | yes | the layer whose job it is to catch such a defect: `gate`, `tests`, `review` or `human` |
| `caught_by` | yes | guardrail ids, or `tests`, `review`, `human`; empty when the defect escaped |
| `correction` | yes | `test`, `rule`, `type`, `codegen` or `none(<reason>)` |
| `summary` | yes | a text |
| `note` | no | a text |

A catch by a guardrail of layer `gate` counts only when a tracked replay report of that guardrail
fires on the introducing commit and not on its first parent: `.square2/replay/<id>.json`, or any
`.json` file directly below `.square2/replay/<id>/`.

## Guardrails

### Kinds

| Kind | Run by | Notes |
|---|---|---|
| `engine` | one of the seven engines, inside `check` | needs `check.engine`, `scope`, `instead` and both fixture trees when it runs |
| `builtin` | the tool, inside `check` | its id is one of the built-in ids below; it has no `check` and no `scope` |
| `external` | something else: a test suite, a type checker, the review, a process, prose, a build | `check` never runs it; the judge ratchets its state; the ledger counts it |

### States

| State | Rank | Runs | A finding |
|---|---|---|---|
| `retired` | 0 | no | |
| `demoted` | 1 | no | |
| `proposed` | 2 | no | |
| `observe` | 3 | yes | advisory: printed on standard error, never changes the exit code, never baselined or excepted |
| `enforce` | 4 | yes | `new`, `baselined` or `excepted`; a new finding gives exit 1 |

A change to a higher rank is free for the judge; a change to a lower rank needs an approval. A
guardrail in `observe` or `enforce` needs a valid proof; no setting turns this off.

### Engines

Each engine reads the files of `scope` minus `exclude`, minus the globs that no engine reads:
`.git/**`, `node_modules/**`, `**/node_modules/**`, `.square2/**`, `generated` of the policy and
the vendored path.

| Engine | What it runs | Options |
|---|---|---|
| `pattern` | nothing: a regular expression in the tool | `pattern` (a JavaScript regular expression; no backreference, no nested quantifier), `flags` (any of `i`, `m`, `s`, `u`), `require_absent` (a file where this also matches is not reported), `message` |
| `suppressions` | for JavaScript and TypeScript files, a Node program that loads the `typescript` package of the repository to read the comments (without that package: `[S2-ENGINE-MISSING]`); Python files are read inside the tool. It finds `eslint-disable`, `oxlint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `noqa`, `ruff: noqa`, `flake8: noqa` and `type: ignore` | none; the guardrail key `require_reason` reports only those without a reason |
| `eslint` | the ESLint of the repository | `rule`: the ESLint rule id (required) |
| `oxlint` | the Oxlint of the repository | `rule`: the rule as the Oxlint config names it, for example `no-console` or `typescript/no-explicit-any` (required); the other names that Oxlint takes for a plugin, such as `@typescript-eslint`, name the same rule |
| `depcruise` | the dependency-cruiser of the repository | `rule`: the name of a forbidden rule of its configuration (default: the id after `S2-DEP-`, in lower case); `match_specifier`: `true` also reports an import whose written specifier matches the rule when the resolved path does not |
| `ruff` | ruff, or `engines.ruff.command` of the policy | `select`, `ignore`, `args` |
| `command` | the program of `argv` | `argv`: a list; `{root}` is the tree to check, `{repo}` the repository, and a first word `node` is the running Node |

The program of a `command` guardrail prints one JSON object on each line of standard output:
`{"path": "src/app.js", "line": 3, "subject": "what is wrong"}`; `line` is optional, and other lines
are ignored. `subject` is the input of the fingerprint, so a path in it is written relative to the
root, as in `path`. The `pattern` engine gives each file two seconds; a file that takes longer is
`[S2-PATTERN-TIMEOUT]` and the guardrail is not judged in that run (exit 2). The configuration of
`eslint`, `oxlint` and `depcruise` is `engines.<name>.config` of the policy, else the default file
name of the tool at the top of the repository; of the default names of Oxlint at most one may
exist there, as Oxlint requires.

`oxlint` always gets the configuration by its path, so the configuration files of the directories
below, which Oxlint loads otherwise, cannot change what it reports. `eslint` and `oxlint` present a
fixture file at a path inside the scope of the guardrail, so the globs of the configuration apply
to it as to a file of the repository: `eslint` reads it from standard input under that path, and
`oxlint` lints it in a temporary view of the repository
([decision](decisions.md#fixtures-in-a-view)). A fixture file that the Oxlint configuration
ignores at that path (`ignorePatterns`) is `[S2-ENGINE-FAILED]`, and so is a file that Oxlint
cannot parse.

### Built-in checks

A built-in check runs only when its record exists in `observe` or `enforce`.

| Id | Checks |
|---|---|
| `ARCH-UNIT` | every member that a workspace tool lists (pnpm, uv, a TypeScript solution, a directory glob) is exactly one declared unit |
| `ARCH-EXPORTS` | the keys of a package's `exports` equal the unit's `entrypoints` |
| `ARCH-TSCONFIG` | every unit with a `tsconfig.json` is built by a declared solution |
| `ARCH-GENERATED` | a file with a generated-file header or name is a registry output, vendored or excluded |
| `ARCH-REGISTRY` | every registry output equals a fresh generation, by bytes and executable bit |
| `ARCH-RESERVED` | the reserved files keep their rules (`strict`, `unique_prefix`, `append_only`) |
| `ARCH-SYNC` | the block markers are well formed, and the enforcement block equals a fresh one |
| `ARCH-LEDGER` | every line of the ledger is valid, its commits resolve, and its catches have replay reports |
| `ARCH-POLICY` | the judge; `check` never plans it, `square2 judge` runs it |

### The enforcement block

`square2 generate` writes a table into `enforcement_file` of the policy, between a line
`<block_begin> enforcement` and a line `<block_end> enforcement`. A marker line may stand inside a
comment that starts with `<!--`, `#`, `//` or `/*`. The table has the header
`| Guardrail | State | Law | Checked by |` and one row for each guardrail, those in `enforce` first
and then those in `observe`, each group sorted by id. The command is `commands.check` of the policy
for kind `engine` and `builtin`, `square2 judge` for `ARCH-POLICY`, and `check.command` or the words
`no command` for kind `external`. A `|` in a text is written `\|`; the rest of a law is written as
it is.

A marker line counts in every file that `generated_marker.exclude` does not leave out, also inside
a fenced code block. A marked block other than the enforcement block of `enforcement_file` is an
`ARCH-SYNC` finding.

## Globs

One dialect for every glob of the model and of `--only`:

- `**` matches whole path segments; `*` and `?` match inside one segment.
- `[...]` is a class of characters, `[!...]` a negated one; a `+` after a class repeats it.
- `{a,b}` gives alternatives.
- A literal bracket is a class of one character: `app/[[]id[]]/x.ts`.
- No backslash. A glob may start with `./`; a `.` or `..` segment anywhere else is refused.
- At most three repeats (`*`, or a class with `+`) in one segment of one alternative, and at most
  three `**` segments; `**` segments that follow each other count as one.
- A `scope` or `exclude` glob must be in the composed form of Unicode (NFC).

## Commands

Every command takes `--root <dir>` (the repository; default: the top level of the work tree of the
current directory) and `--help`. A value follows its option as the next argument or after `=`, as
in `--base=main`. A value is never empty and never starts with a dash. An unknown option, an option
given twice, an argument too many and `--` are `[S2-USAGE]`, exit 2, and the command does nothing
else. The one exception is `--files` of `impact`: it may be given more than once, and takes one or
more paths each time.

| Command | What it does | Exit |
|---|---|---|
| `square2 check [--only <ids>] [--base <rev>] [--report <path>] [--format github] [--cache-report]` | the self-test, then every guardrail in `observe` and `enforce` on the work tree; when the model has `ARCH-REGISTRY` in `observe` or `enforce`, the `prepare` commands of the registries run first, whatever `--only` selects (a failed one ends the run with exit 2); none runs when `ARCH-REGISTRY` is absent or not in `observe` or `enforce`, in `replay` of another guardrail, or in `impact`, so a guardrail whose engine reads output of a prepare command gets it there only when the output exists | 0 pass, 1 a new finding or a stale baseline entry, 2 no verdict |
| `square2 judge --base <rev> [--head <rev>] [--report <path>]` | compares the model, the evidence and the protected files of the base with the result of merging the head into the base | 0 no change or an approved change or adoption, 1 a change without approval, 2 no verdict |
| `square2 selftest [--only <ids>]` | every planned engine guardrail fires on its `bad` fixture and not on its `good` one; when the model has `ARCH-REGISTRY` in `observe` or `enforce`, the `prepare` commands of the registries run first, as in `check` (whatever `--only` selects), and a failed one ends the run with exit 2 | 0, 2 |
| `square2 generate` | runs every registry generator in the checkout, then writes the enforcement block | 0, 1 a generator failed, a path was refused or the enforcement block cannot be written (a problem of its markers), 2 |
| `square2 explain <path> [--json]` | what the model says about a path: unit, layer, zones, stores, registries, owners, guardrails | 0, 2 |
| `square2 explain --guardrail <id> [--json]` | the state, law, proof and fix of one guardrail | 0, 2 |
| `square2 impact [--base <rev>] [--files <path>...] [--explain] [--json] [--run hermetic]` | the journeys that the changes affect; `--run` runs their commands | 0, 1 a command failed, 2 |
| `square2 journeys --out <dir> [--catalog <path>]` | writes the journey index and the catalogue (default `journeys.json`) below the directory; it reads `package.json` at the top of the repository (its scripts and `journeyPolicy`), and a missing one is `[S2-MODEL]` | 0, 2 |
| `square2 ledger [--check] [--print-recall]` | validates the ledger and its evidence; prints the recall of each layer unless only `--check` is given | 0 valid, 1 a finding, 2 |
| `square2 replay (--guardrail <id> \| --candidate <file> --fixtures <dir>) (--commit <sha> \| --since <days>) [--out <file>]` | runs one guardrail in `enforce` on a commit and on its first parent in a temporary worktree | 0, 2 |
| `square2 baseline show` | the baseline count of each guardrail | 0, 2 |
| `square2 baseline shrink` | runs the whole check, then lowers or drops the entries that the tree no longer has | 0, 2 |
| `square2 baseline grow --approval <id>` | runs the whole check, then adds every new finding, citing a record of `approvals.json` | 0, 2 |
| `square2 exceptions lint` | names the exceptions that have expired | 0, 1 one expired, 2 |
| `square2 archive --sha <sha> --to <dir> <report>...` | publishes the complete reports of one commit into a directory, each written whole | 0, 1 a report left out, 2 |
| `square2 get <key>` | prints one top-level scalar of `policy.json` | 0 printed, 1 unset or `null`, 2 |
| `square2 vendor --from <path\|git-url> --ref <rev>` | copies the tool into `vendored_path` and writes `lock.json` | 0, 2 |
| `square2 review prepare [--branch <name>] [--out <dir>] [--pr <n> --base <sha> --head <sha> \| --from <sha> --to <sha>] [--repo <owner/name>]` | reads the state issue and writes the review context (default `square2-review`) | 0, 2 |
| `square2 review run [--context <dir>] [--out <dir>] [--model <deployment>] [--fallback-model <deployment>] [--allow-same-family]` | the analysis: codex in a read-only copy of the tree, with no GitHub credentials | 0, 1 credentials found, 2 |
| `square2 review validate [--context <dir>] [--analysis <dir>] [--out <path>] [--allow-same-family]` | validates the output of the model | 0, 1 nothing to publish, 2 |
| `square2 review publish [--context <dir>] [--analysis <dir>] [--allow-same-family] [--branch <name>] [--test [--nonce <id>]] [--repo <owner/name>]` | checks freshness, publishes finding issues, moves the state issue forward | 0, 1, 2 |
| `square2 review guard-env` | exits 1 when `GITHUB_TOKEN`, `GH_TOKEN` or `ACTIONS_RUNTIME_TOKEN` is set | 0, 1, 2 |
| `square2 budget [--repo <owner/name>]` | the month-to-date minutes of the square² workflows; warns on the state issue | 0, 2 |
| `square2 publish-gate [--report <path>] [--branch <name>] [--test [--nonce <id>]] [--repo <owner/name>]` | publishes the findings of class `new` of a report of `check` as issues (default `square2-report.json`; the whole plan only; the configured branch only, unless `--test`) | 0, 2 |

Details:

- `<ids>` is a comma-separated list of guardrail id globs, for example `S2-DEP-*,ARCH-UNIT`.
- `check --base <rev>` names the base for the reserved-file check (`ARCH-RESERVED`); a revision
  that does not resolve is `[S2-HISTORY]`, also when no planned check needs it. When that check is
  planned, its base is the merge base of HEAD with `<rev>`; without `--base`, the merge base of
  HEAD with `origin/<branch>`, else with `origin/HEAD`. When none of them resolves, an entry with
  `append_only` stops `check` with `[S2-HISTORY] reserved entry <id> is append_only, and the base
  commit cannot be resolved`, exit 2, and the entries without `append_only` are checked on the
  tree alone; `--base <rev>` names the base and is the way out (for example in a clone without a
  remote). `check` reads no baseline, exception or approval of another commit.
- `check --format github` adds annotations for GitHub Actions and appends a summary to the file of
  `GITHUB_STEP_SUMMARY`.
- `check --cache-report` keeps the report of a finished check of a clean HEAD with the whole plan
  under `square2-reports/` of the git directory, for `archive`.
- `--report` of `check` and `judge` never names a path inside `.square2/` or inside the vendored
  directory. `--out` of `replay` may name a file below `.square2/replay/` and no other path there.
- `judge` reads git objects only. Its revisions must resolve (`[S2-HISTORY]`), the merge needs git
  2.40 or later (`[S2-TOOL]`), and a clone whose configuration defines a merge driver is refused
  (`[S2-TOOL]`). A bare repository works.
- `replay --since <days>` walks the first parents of HEAD, at most 500 commits.
- `impact` selects every journey when it is in doubt: a path outside every unit, a base that does
  not resolve, a workspace tool that fails.
- Every command except `vendor`, `judge`, `review run` and `review guard-env` first compares the
  vendored copy with `lock.json` of the work tree (`[S2-VENDOR]`). `judge` compares the running
  copy with `lock.json` of the base commit instead (`[S2-VENDOR]`). `vendor` writes a new copy
  and lock, and `review run` and `review guard-env` work on no repository.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | pass |
| 1 | a new finding of a guardrail in `enforce`, a stale baseline entry, a change without approval (`judge`), or the "1" of the table above |
| 2 | no verdict: bad arguments, a tampered copy, an invalid model, shallow history, converted line ends, a missing or failed engine or workspace tool, a guardrail that could not be judged, a write into the tree, a failed self-test, an internal error |

On SIGINT, SIGTERM or SIGHUP, `check`, `selftest`, `baseline shrink`, `baseline grow`, `replay` and
`vendor` stop the programs they started, remove their temporary directories and end by the signal;
a program that one of those programs starts itself (a build through `sh -c` or `pnpm`) is stopped
only when the signal reaches the whole process group, as Ctrl-C in a terminal does, not when it is
sent to the process of the tool alone (`kill <pid>`).

## Output

A finding is one line:

```text
[ID] path[:line] message — Instead: fix
```

A diagnostic has the same form with a code `[S2-...]` in place of the id; some name a path, for
example a `[S2-MODEL]` line names the model file and a `[S2-BASELINE-STALE]` line the path of the
entry. Lines are sorted, so they do not depend on the order in which checks finish.

A finding is the data of its check: `path` (relative to the root), `line`, `subject`, `message` and
the fix. `check` changes no text of a finding, on standard output or in the report: a `pattern`
guardrail that finds `"/tmp/cache"` in a file prints `matches /tmp/cache` on every machine. A
diagnostic (a `[S2-...]` line of exit 2, and `diagnostics` of the report) and `engine_versions` of
the report are the tool's own text; they pass one function for paths with the roots of the run
only, so the repository root and the checked tree are shown as `.`, while the temporary directory
of the system and the home directory are not replaced there. The same tree at two paths gives the
same lines and the same report, with one exception: the `subject` and the `message` of a finding
are what the check gave, and the fingerprint is made from the subject. For each engine they are:

- `pattern`: the matched text (a text that looks like a secret is redacted), and `matches <text>`
  (or `message` of its options);
- `suppressions`: the suppression comment with its codes, and `has suppression <comment>` (with
  `without a reason` at the end when `require_reason` is set);
- `eslint`: the message of the ESLint rule, as both;
- `oxlint`: the message of the Oxlint rule, as both;
- `ruff`: the code of the rule and its message, as both;
- `depcruise`: the imported module as the import writes it (or as dependency-cruiser resolves it),
  and `imports <module>`;
- `command`: the `subject` that the program printed, as both.

`check` changes none of this text. So a check that gives a text with the path of the checkout,
for example a rule of ESLint, Oxlint or ruff whose message names it, gets a line and a fingerprint that
differ between two checkouts. For a `command` guardrail, whose program is given the root, `check`
prints this notice when a subject holds the path of the checkout, and changes nothing:

```text
notice: guardrail <id>: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root
```

The line of a check whose
program failed (also `cannot list the solution graph` of `ARCH-TSCONFIG` and the `[S2-TOOL]` line
of a failed pnpm or uv) holds the exit code and no text that the program printed, and a finding
holds only what its engine reports as the finding. A program that cannot start or is stopped is
named by a fixed label (`eslint`, `dependency-cruiser`, `ruff`, `the command of guardrail <id>
(<first word of its command as the model writes it>)`), and the error by its code, for example
`could not start (EACCES)`.

When a program that a check started fails, its last lines go out as notices on standard error,
each after a label of the program (for example `eslint`, `ruff`, or `guardrail <id>` for the
program of a `command` guardrail): the lines of
its standard error, else of its standard output, together and in the order in which it printed
them. At most twenty lines go out for each program; the lines that only locate a crash of Node
(stack frames, the version line, the location and pointer lines) do not count. Colour sequences are
removed; the path of the repository is shown as `.`, the temporary directory as `<tmp>`, the home
directory as `~`, and the temporary output directory of a registry generator as `<out>`; a line that
looks like a secret is replaced by a fixed text; a line is cut at 500 characters. A program of an
engine or of the unit checks that printed nothing gives the one notice
`<label>: it printed nothing`. The notices of a failed registry generator pass the same rules. A
program that is stopped by a signal or by its time limit gets the label of its line instead, for
example `the command of guardrail <id> (<first word>): ...`. A finding line, a diagnostic line and
a notice escape control and direction characters. Output that is data does not: `impact --json`, for example, prints a file
name with a direction character as it is, inside its JSON.

The line of exit 2 of `judge`, `impact`, `replay` and the other commands for a failed git or tool
may hold the first line that the program printed. No report of `check` and no published issue holds
such a line.

Streams:

- **Standard output**: the new findings, the stale baseline entries and the diagnostics of an exit
  2; the lines of `explain`, `impact`, `ledger`, `baseline` and `exceptions lint`.
- **Standard error**: advisory findings (each line starts with `advisory `), notices, and the
  closing line, for example `square2: ok (...)` or `square2: failed (...)`.
- **Data only on standard output**: `get` (the value), `judge` (the `[S2-POLICY]` lines,
  `policy_digest: <hex>`, `policy_approval: <id> by <approver>`, `[S2-ADOPTION]`), `replay` (the
  report, when there is no `--out`) and every `--json` form. For these commands every diagnostic
  goes to standard error.

A closed pipe ends the writes to that stream only; the exit code stays. An error of the tool's own
code is one line `[S2-TOOL] internal error: <message>`, with its stack on standard error, exit 2.

## Diagnostic codes

| Code | Exit | Meaning |
|---|---|---|
| `[S2-USAGE]` | 2 | the arguments are wrong, or a command was refused before it started |
| `[S2-MODEL]` | 2 | the model is not valid: schema, canonical form, a duplicate id, a bad glob, a missing reference, fixture or proof |
| `[S2-VENDOR]` | 2 | the vendored copy does not match `lock.json`, or `vendor` refused to write |
| `[S2-HISTORY]` | 2 | a revision does not resolve, or the history is shallow where it is needed |
| `[S2-EOL]` | 2 | a model file or a registry output has CRLF line ends in the work tree and LF in the index |
| `[S2-TOOL]` | 2 | the tool cannot do its work: git or a workspace tool is missing or failed, a file cannot be written, git is older than 2.40, an internal error |
| `[S2-ENGINE-MISSING]` | 2 | an engine or its configuration is not installed |
| `[S2-ENGINE-FAILED]` | 2 | an engine failed, timed out or printed output that cannot be read |
| `[S2-PATTERN-TIMEOUT]` | 2 | a regular expression of a `pattern` guardrail took too long on a file (a notice; the guardrail is not judged) |
| `[S2-SELFTEST]` | 2 | a guardrail did not fire on its `bad` fixture, or fired on its `good` one |
| `[S2-WROTE]` | 2 | `check` or `replay` changed a tracked or unignored path |
| `[S2-BASELINE-STALE]` | 1 | the baseline lists more findings than the tree has; run `square2 baseline shrink` |
| `[S2-EXCEPTION-EXPIRED]` | 1 | `exceptions lint`: an exception has expired and covers nothing |
| `[S2-POLICY]` | 1 | `judge`: one change that needs an approval at the base, or in the change itself when `approval_source` of the base's policy is `"candidate"` |
| `[S2-ADOPTION]` | 0 | `judge`: the base has no `.square2/policy.json`, so there is nothing to weaken; it comes before any other check of the base, also before the comparison of the running copy with a `.square2/lock.json` that the base still holds from an older tool |
| `[S2-JUDGE]` | 2 | `judge`: the head does not merge cleanly into the base, the histories are unrelated, or the candidate's model has a format that this tool does not read |
| `[S2-GIT]` | 2 | review: git failed on the reviewed range |
| `[S2-REVIEW]` | 2 | review: a part of the vendored copy cannot be loaded |
| `[S2-REVIEW-PREPARE]` | 2 | review: the range or the review settings are wrong |
| `[S2-REVIEW-MODEL]` | 2 | review: the endpoint, the key or the deployment is missing, the model run failed, or its output is missing |
| `[S2-REVIEW-FAMILY]` | 2 | review: a deployment is not of the family of the selected reviewer, and `--allow-same-family` is not given |
| `[S2-REVIEW-CREDENTIALS]` | 1 | review: the model step has GitHub credentials in its environment |
| `[S2-REVIEW-INVALID]` | 1 | review: the output of the model is not valid; nothing is published |
| `[S2-PUBLISH]` | 2 | publishing failed: no token, an unknown repository, an error of GitHub |
| `[S2-PUBLISH-BRANCH]` | 2 | the review is of another branch than `branch` |

## The report

`check --report <path>` and `judge --report <path>` write one JSON document in canonical form that
matches `schemas/report.v2.json`. A run of `check` with `[S2-USAGE]` writes no report.

<!-- keys: report.v2.json# -->
| Key | Meaning |
|---|---|
| `schema_version` | `2` |
| `command` | `check` or `judge` |
| `tool` | the running tool: `version` |
| `head_sha` | the checked commit |
| `base_sha` | for `judge`, its base commit; for `check`, the base of the reserved-file check when that check is planned and has a base, else `null` |
| `model_digest` | the SHA-256 of the canonical JSON of the policy, the guardrails and the architecture |
| `plan` | what was planned (see below) |
| `today` | the date of the run, `YYYY-MM-DD` (`SQUARE2_TODAY` sets it) |
| `exit_code` | the exit code |
| `guardrails` | the counts of each planned id (see below) |
| `findings` | every finding (see below) |
| `stale` | every stale baseline entry (see below) |
| `expired_exceptions` | the ids of the exceptions that have expired |
| `engine_versions` | the version of each check that ran, the engines and the built-in checks |
| `diagnostics` | the diagnostic lines |
| `policy` | `null` for `check`; the verdict of `judge` (see below) |

`tool`:

<!-- keys: report.v2.json#/properties/tool -->
| Key | Meaning |
|---|---|
| `version` | the version of the running tool |

`plan`:

<!-- keys: report.v2.json#/properties/plan -->
| Key | Meaning |
|---|---|
| `mode` | `all` or `only` |
| `only` | the id globs of `--only` |
| `guardrails` | the planned ids |

The counts of one guardrail in `guardrails`:

<!-- keys: report.v2.json#/$defs/stats -->
| Key | Meaning |
|---|---|
| `state` | its state |
| `hits` | its findings: `new + baselined + excepted + advisory` |
| `new` | findings that no baseline entry and no exception covers |
| `baselined` | findings that the baseline covers |
| `excepted` | findings that an exception covers |
| `advisory` | findings of a guardrail in `observe` |
| `unknown` | `true` when a check could not judge it |

A finding:

<!-- keys: report.v2.json#/$defs/finding -->
| Key | Meaning |
|---|---|
| `guardrail` | the guardrail id |
| `path` | the path, or `.` for the whole repository |
| `subject` | the stable text that the fingerprint uses |
| `line` | the line, or `null` |
| `message` | what is wrong |
| `instead` | the fix |
| `fingerprint` | `sha256(guardrail NUL path NUL subject)` |
| `occurrence` | the index among findings with the same fingerprint |
| `class` | `new`, `baselined`, `excepted` or `advisory` |
| `exception` | the id of the exception that covers it, when `excepted` |

A stale baseline entry:

<!-- keys: report.v2.json#/$defs/stale -->
| Key | Meaning |
|---|---|
| `fingerprint` | the fingerprint |
| `guardrail` | the guardrail id |
| `path` | the path |
| `subject` | the subject |
| `count` | the count that the baseline lists |
| `found` | how many the tree has |

The verdict of `judge` in `policy`:

<!-- keys: report.v2.json#/$defs/policy -->
| Key | Meaning |
|---|---|
| `base` | the base commit |
| `head` | the head commit |
| `merged_tree` | the tree of the merge of the head into the base |
| `adoption` | `true` when the base has no `.square2/policy.json` |
| `changes` | each change as `[key, before, after]` |
| `digest` | the digest of the changes, or `null` |
| `approval` | the id of the approval that admits them, or `null` |

The words of `class` follow SARIF: `new` is its "new", `baselined` its "unchanged", and a stale
entry its "absent".

## Environment

| Variable | Read by | Meaning |
|---|---|---|
| `SQUARE2_TODAY` | every command | the date of the run, `YYYY-MM-DD`; default today in UTC |
| `GITHUB_TOKEN` | `review prepare`, `review validate`, `review publish`, `publish-gate`, `budget` | the token for GitHub; without it `review prepare` reads no state issue and reviews the last 24 hours |
| `GITHUB_REPOSITORY` | the same | the repository, when `--repo` is not given |
| `GITHUB_API_URL` | the same | the address of the GitHub API; default `https://api.github.com` |
| `GITHUB_REF_NAME` | `publish-gate`, `review prepare` | the current branch, when `--branch` is not given |
| `GITHUB_RUN_ID` | `publish-gate --test`, `review publish --test` | the nonce of a test publication, when `--nonce` is not given; else the time of the run |
| `GITHUB_STEP_SUMMARY` | `check --format github`, `publish-gate`, `budget`, `review run`, `review validate`, `review publish` | the file of the step summary that they append to |
| `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_RUNTIME_TOKEN` | `review guard-env`, `review run` | must not be set: when one is, the command exits 1 with `[S2-REVIEW-CREDENTIALS]` |
| `SQ2_AZURE_OPENAI_ENDPOINT`, `SQ2_AZURE_OPENAI_API_KEY`, `SQ2_REVIEW_MODEL`, `SQ2_REVIEW_FALLBACK_MODEL`, `SQ2_LLM_BASE_URL`, `SQ2_LLM_RETRIES` | `review run` | see [auth](auth.md) |
| `SQUARE2_CODEX_BIN` | `review run` | the codex program; default `codex` |
| `SQUARE2_TYPESCRIPT` | the `suppressions` engine | a directory that holds a `typescript` package, looked at after the repository when the engine loads `typescript` |

The table leaves out the variables that the tool only passes on or sets for a program it starts
(the allowed names below, and `HOME`, `USERPROFILE` and `CODEX_HOME`, which `review run` sets for
codex), and `RUNNER_TEMP`: only a library function of the review reads it, when it is given no
output directory, and the command line always gives one.

Every program that the tool starts gets only an allowed part of the environment, without a shell.
Names are compared without case. A check may add its own variables, for example `SQUARE2_ROOT` for
the program of a `command` guardrail. The programs that run the code of the repository (the engines
and the built-in checks of `check`, `selftest` and `replay`, among them pnpm, uv and tsc of the
units check, the prepare and generator commands of the registries in `check` and `generate`, and the
journey commands of `impact --run`) also get the variables that `policy.env` names, by their exact
names, when the caller's environment sets them; so do the candidate replays of `review publish`,
which run `replay`. git, the judge, `vendor`, the model step of the review (`review run`), `budget`
and `publish-gate` never do, and the "never passes" rules hold for every name. `policy.env` may also
not name a fixed list of names known to carry or point to credentials, or to change how the tools
load code, trust certificates or read their configuration, even where no "never passes" rule
matches them: a name that starts with `LD_`, `DYLD_`, `GIT_`, `PNPM_CONFIG_`, `NPM_CONFIG_`, `YARN_`
(through such a setting pnpm sets `NODE_OPTIONS` for every script it starts), `OPENSSL_` or
`COREPACK_`; the names `BASH_ENV`, `ENV`, `PYTHONSTARTUP`, `PYTHONINSPECT`, `PYTHONUSERBASE`,
`PYTHONPLATLIBDIR`, `PYTHONBREAKPOINT`, `PYTHONWARNINGS`, `NODE_PATH`, `JAVA_TOOL_OPTIONS`,
`_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `CLASSPATH`, `PERL5OPT`, `PERL5LIB`, `PERLLIB`, `RUBYOPT`,
`RUBYLIB`, `GCONV_PATH`, `PNPM_SCRIPT_SHELL`, `PREFIX`, `DESTDIR`, `NODE_TLS_REJECT_UNAUTHORIZED`,
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `SSL_CLIENT_CERT`, `REQUESTS_CA_BUNDLE`,
`CURL_CA_BUNDLE`, `SSH_AUTH_SOCK`, `NETRC`, `PGPASSFILE`, `KUBECONFIG`, `DOCKER_CONFIG`, `MYSQL_PWD`
and `GOOGLE_GHA_CREDS_PATH`; and a name that holds `API_KEY`, `ACCESS_KEY`, `PRIVATE`, `AUTH`,
`COOKIE` or `BEARER` as a word (between underscores or at either end). Names are compared without
case; a name such as `DATABASE_URL` stays allowed. Such a name is `[S2-MODEL]` when the model loads;
the list applies to declared names only (the tool itself gives git some `GIT_*` variables, and the
allow-list keeps `npm_config_cache`, `npm_config_store_dir` and `COREPACK_HOME`). The list is not
complete and cannot be: other variables of the caller can hold credentials or change how a tool
behaves. The gate is the approval at the base: an approver treats every declared name as visible to
the checked code, because its value reaches every program that runs the code of the repository. A
repository whose base vendors 0.2.0 first lands 0.2.1 and only then adds `env`: the judge runs the
copy of the base, and 0.2.0 refuses a key it does not know.

| Rule | Names |
|---|---|
| passes: the name | `PATH`, `PATHEXT`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `APPDATA`, `LOCALAPPDATA`, `VIRTUAL_ENV`, `PYTHONHOME`, `PYTHONPATH`, `PYTHONUTF8`, `CI`, `PNPM_HOME`, `COREPACK_HOME`, `npm_config_cache`, `npm_config_store_dir` |
| passes: a name that starts with | `UV_`, `RUFF_`, `PIPX_` |
| never passes: a name that holds | `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `_API_KEY` |
| never passes: a name that ends with | `_KEY` |
| never passes: a name that starts with | `GITHUB_`, `GH_`, `ACTIONS_`, `SQ2_` |
| never passes: the name | `NODE_OPTIONS` |
