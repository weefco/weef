# Differences from hermes-workflows

weef reads graphs written for hermes-workflows. This page compares weef with hermes-workflows release 2.9.4 and lists the exceptions: where weef refuses, reads or runs a graph differently.

## A graph that is refused or read differently

- A node id that aliases a fan-out item path (a node `fan.1` beside a fan-out `fan`) is refused before a run exists, with both nodes and both paths named. hermes-workflows accepts the graph and lets the two nodes share a work directory and a record file.
- `requires_plugin` is not held to a release: weef judges a graph by the keys it uses, so a graph that asks for a later release and uses only what weef serves runs. A key weef does not serve is refused by the row that names it, for example `fanout.quorum_mode: "settle"` or a `meta.<step>.<key>` read in a `when` (part of wf/1 since 2.5.0 and not served here). hermes-workflows refuses any floor above its own release.
- An `exec` step with `parse: json` reads up to 1,048,576 bytes of its stdout and fails its schema above that; hermes-workflows captures 32,768 bytes of it before parsing, so a larger JSON answer can parse here and fail there. With the default `parse: text` both finish `done`, keeping 32,768 bytes (a head and a tail) with a truncation marker.
- A `max_turns` that is not a whole number, on a step or in `defaults`, is refused at the door. hermes-workflows accepts it.
- `shape: null` and `defaults.max_turns: null` count as unset, with no warning, and an agent with no `max_turns` runs with no turn cap. hermes-workflows accepts both keys and then fails with an error and no verdict when it checks its budget warning.
- A `when` on a gate may read only the fields weef's record of that gate can carry: a read of `at`, `_ui`, `owner_routing`, `_def` or `fp_rule_version` is refused, and `answer_raw`, `answer_detail` and `_machine` are admitted only where the gate declares them. hermes-workflows admits that wider set for every gate, and both engines refuse a field no gate record carries.
- A step may name a `profile` only where the harness has that profile: the Hermes adapter offers the profiles that take work from the home, and other harnesses refuse the step. hermes-workflows reads profiles from `HERMES_HOME` itself.
- A dotted path such as `a.b.x` resolves to the longest matching step id, and one that fits two steps is refused at the door naming both. hermes-workflows cuts at the first dot, so it reads step `a` even where `a.b` was meant.
- A gate check whose `wait_s` is 3600 seconds or more and that names no `timeout_s` is refused at the door: `timeout_s` defaults to 3600, so the first check would come at or after the deadline (the refusal says to write a `timeout_s` above `wait_s`, or to lower `wait_s` at the 86400 cap). hermes-workflows accepts it and the check never runs.
- The `defaults` of a graph and the presets of a `shape` are applied after `where` and `by` have chosen, so a step whose `by` case sets `shape: recon` gets 2400 s and 100 turns. hermes-workflows applies them before, and the step keeps the limits it had without the case.
- A saved graph fills a `{run.KEY}` in a gate's `default_option` as it does in the `options`. hermes-workflows leaves it as it is written, so after the fill it is none of the options.

## How a run goes

- A run whose graph can go no further closes with verdict `failed` and a graph-stuck record. hermes-workflows records no verdict and leaves the run `interrupted`.
- A join behind a step whose failure `on_fail` catches waits for the catch and then reads that parent as skipped, so the join is `done` without its keys. hermes-workflows fails the join and the run with it.
- A `join` or `echo` directly behind a `consolidate` step runs as soon as the consolidate step is recorded. hermes-workflows can end the run graph stuck with it pending.
- A step that was skipped behind a failure is decided again when the run is retried. hermes-workflows keeps the skip.
- A retry, or an amendment that removes the step that caused an abort, lifts the abort; an amendment that changes the causing step does so in both engines. hermes-workflows lifts it only for an amendment that adds or changes that step.
- A kill that names a gate is refused as `no_agent` and the gate stays open. hermes-workflows answers ok and changes nothing.
- A build step is asked only for the `failure` line, and any step that reports it fails as `declared_failure`. hermes-workflows also asks for `{"node_outcome": "success"}` and lets that token outrank what the child printed.
- An `exec` step runs beside the other steps, as many at a time as agents may, takes no agent's seat, and `kill` or `stop` ends it at once; after a crash it runs again from its start, never beside an earlier run of itself. hermes-workflows runs an `exec` step in the scheduler alone, one at a time, and starts no agent until it is over.
- A child that reaches its time limit is ended there, at the wall its author declared. hermes-workflows grants one extension of half the wall when the child's log or session moved in the last 120 s.
- An agent that had replied when its round ended, and every round after a note that no round has answered yet, is told why it is asked again: the kind of the end and its code (never what a model, a provider or a harness wrote of it), how much time it has when the prompt goes out, and to go on. In a new session it gets its folder and the number of files there as well, and the whole task always follows the note. hermes-workflows starts a new session with a preamble: what the dead attempt had saved, and the end of its log.
- A 429 that says `Rate limit reached` is transport and the step is asked again. hermes-workflows classes it `quota_exhausted` and never asks again; a 429 that says `usage limit`, `quota exceeded` or `insufficient_quota`, or names a reset in minutes or hours, is `quota_exhausted` in both.
- The work-directory note in a prompt depends on the step: only a step that declares `effects` gets the full artifact-first rule, any other gets one line naming its directory, and a `read_only` or `single_call` step gets none. hermes-workflows puts the whole note in every child's prompt, including a `read_only` one.

## Gates and answers

- The host requires approval for a gate's `wait.until_argv` check before it runs, and the harness decides how it is obtained; hermes-workflows runs the check unasked.
- An answer to a gate, or its `hold_timeout`, takes effect at once, so what waits behind the gate starts while other agents still run. hermes-workflows applies an answer or a timeout only when nothing else can move.
- When a question is still open and another step has failed, the run is held and exits 0, and `weef release` still answers it. hermes-workflows leaves with the run failed.
- A gate check cut at its time limit records `last_exit: null` and `check timed out after <n>s`. hermes-workflows records `last_exit: -9` and a stderr tail naming the limit.
- An answer that lands just before the run aborts is kept and the gate is `done` with it. hermes-workflows drops it and leaves the gate pending.

## Budgets and limits

- A step the spend cap refuses carries a `budget` block naming the scope, the cap, what was spent and the estimate. hermes-workflows records no such block.
- When the budget is spent, the cap is asked before a step's empty item list or unreadable input, so the step is `budget_exhausted` and the run ends `partial`, exit 0. hermes-workflows looks at the step first and fails the run.
- A schema correction after the budget is spent goes on in the same conversation without asking the cap again. hermes-workflows starts a new child, asks the cap and refuses it.
- A fan-out the spend cap refuses before any item ran is one refusal of the step, with a `budget` block and no item rows. hermes-workflows marks the run failed with a refused row for each item.
- After the first spend-cap refusal, nothing else starts, opens or settles except a fan-out that has already begun, and the run closes `partial` even if a skipped step owes a reason. hermes-workflows lets steps still start or settle while any agent runs, and fails the run over a reason owed.
- The number of agents a run may ask for comes from what the adapter says the machine allows, never below 4 steps and 8 items, and a graph asking for more gets a launch warning. hermes-workflows cuts it to its own settings, 4 and 8 by default, without a word.
- `concurrency` counts steps and fan-out items alike, one seat each, so it is the number of agents of a run at work at once. hermes-workflows counts only steps and does not hold fan-out items back by it.
- Under `concurrency`, a free seat goes to the first waiting step in the graph's order. hermes-workflows gives it to the step that has been ready longest.

## Fan-outs

- A fan-out that stops at its bar starts no item past that bar, and marks the rest failed with `error_class: cancelled` and `stopped before launch`. hermes-workflows hands every item to its pool and cancels only the lanes that have not launched when the quorum moment arrives.
- A zero-item fan-out's abort still carries the agent lanes that the wave admitted, so they run to a terminal state instead of stranding. hermes-workflows empties the next ready set and can strand those lanes.
- A fan-out whose failure `on_fail` catches keeps the row of each item, with its answer or its error, in its record. hermes-workflows keeps only the reason the fan-out failed.
- A fan-out with a `consolidate` step is over when its items are. hermes-workflows keeps it open until all batches of the consolidate step are done, so what follows the fan-out waits for them too.
- When its fan-out is served, a `consolidate` step's status at tally time, before `on_fail` and effect checks, says whether an answer that existed was lost: `done` when every answer was taken in (an item with no answer of its own is only named in `missing`), `failed` when answers existed and no batch took any in (naming the batches that failed and what each died of, as far as 900 characters go, or that none finished) or when its inputs could not be read (`no item was taken in: inputs: <ref> not resolvable`), and `partial` with the rest in `remaining` when a batch died with some of them. hermes-workflows says `done` with a tally whatever its batches took in unless the step's own effect gate fails it at commit. A retry asks again for the answers that a failed consolidate step lost, and for those of a `partial` one when a step failed because of that; one that blocks nothing stays `partial`. An amendment made before the step is over asks for them too, unless the step was killed. The batches that answered stand, except in a `whole` retry and when the step is edited. What the fan-out came to stands in all of this.
- A `consolidate` step whose fan-out was skipped by its `when` fails once every other step it waits for is over (`nothing to fold: its fan-out <id> was skipped`), and is skipped when all of them were. hermes-workflows decides nothing on one that waits for another step too, and the run ends graph stuck. An `on_fail` on the step catches this failure like any other, so with `skip` such a run can end `done`. When `on_fail` caught the failure of the fan-out, the step has failed in that run, as in hermes-workflows (`consolidate source failed: fan-out <id> failed`); once it starts over, the same two rules hold.

## What a run leaves on disk

- Every committed node record is written to `<run>/nodes/<id>.json` and every fan-out item row to `<id>.<i>.json`, and both truncation markers give the dropped count and the record's absolute path. hermes-workflows writes `nodes/<id>.json` at commit, but its batch payload marker gives neither count nor a path an agent can open from its working directory.
- `budget_ledger.json` is written with this run's refusals and never read back. hermes-workflows merges its rows into a ledger file it finds there.
- An effect file that is a symbolic link or a special file is refused: the path and the file are resolved by their real path, and only a regular, size-capped file counts. hermes-workflows tests the path string and reads through the link without a bound.
