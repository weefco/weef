# The proof suite

`proof/` answers one question with evidence rather than intent: does `weef` execute a WOF of every
supported shape, whatever harness runs the model? Each WOF under `proof/wofs/` is a graph; the laws
every run owes are in `proof/laws.ts`; what one WOF adds to them is its predicate, one file per WOF
under `proof/predicates/`. `proof/run.ts` runs every WOF through the `weef` command in a home of its
own, on the harness you name, and judges the laws against what the run left behind.

## Running it on a harness of yours

```
bun run proof -- --on <harness> [--model <provider/id>] [--only a,b] [--keep] [--out file] [--concurrency K]
bun run proof -- --list       # the WOFs, one per line
bun run proof:unit            # the laws themselves, on whole runs with a scripted harness — no model, no tokens
```

`--on` is required: it names the harness whose adapter runs each agent, as the host knows it: one
configured with `weef harnesses --add`, or one installed beside the host. `scripted` is the harness
the repository ships for its own tests (`packages/host/test/support/scripted-adapter.ts`). A harness has its own login and knows its own models; nothing here reads a
key, a base URL or a model catalog. `--model` is handed to the run exactly as written (the host and
the adapter interpret it: for the Pi adapter `<provider>/<id>`, where the provider comes from Pi's
own `models.json`, whose key Pi reads from the environment and never from a file); left out, the
harness takes its own. `--concurrency K` runs K WOFs at a time, default 1. `--keep` leaves each
run's home on disk and prints its path; `--out` names the results file (default
`weef-proof/results.json` in the temp dir), with each WOF's verdict and reason and the counts.

Each WOF starts with `weef run <wof> --on <harness> [--model <id>]`, in a fresh `WEEF_HOME` whose
config names only that harness and its adapter module. The runner keeps a `weef wait` on the run and
answers a question the WOF was given an answer for with `weef release <run> <gate> <answer>`; a hold
whose timer is still to fall is waited out; a command or check gate the door wants approved is
approved with `--approve`, by the ids the door's own refusal names.

## What it costs

`proof:unit` starts no model and spends no tokens. A real run sends the goal of each agent of the
26 WOFs to the model named with `--model`: a few replies per agent, with several agents per WOF and
some fan-outs, caps, walls and retries. The bill is that many tokens at the provider's price, plus
the harness's own login and quota. The wall time is minutes, and each WOF stops at its 15-minute
budget. `--only` runs a few WOFs, `--concurrency` runs several at once.

## What a verdict says

| Verdict | What it says |
|---|---|
| `pass` | Every law held, and the model did what this WOF's laws need to be put to the test. |
| `fail` | weef broke a law, and the reason names it. A run that could not be judged is a `fail` too: the door refused the WOF at launch, or the play itself broke. |
| `inconclusive` | No law broke, but one was never put to the test, because the thing it is about did not happen. The reason names what was missing. This is not a pass. |

`fail` and `inconclusive` stay two things, and the exit code tells them apart:

| Exit | Meaning |
|---|---|
| 0 | every WOF passed |
| 1 | weef broke a law (or a run could not be judged) |
| 3 | nothing was broken, but a model did not do its part |
| 2 | the suite refused the invocation (no `--on`, unknown harness or WOF, bad flag) |

An `inconclusive` is usually a model miss; one that repeats, or a cluster of them, can be weef
withholding tools or a provider refusing. A `fail` needs a person even when the next run passes.

`bun run proof:unit` holds the suite to this on the scripted harness. Every WOF runs whole through
the `weef` command: a scripted model that does its part must pass every proof; one that misbehaves
at random (other files, reworded commands, wrong or missing answers, declared deaths, provider
errors) must never fail one; and a run whose evidence is altered afterwards must fail by the law it
breaks.

## Variables

| Variable | What it does |
|---|---|
| `WEEF_PROOF_SEEDS` | how many ways the scripted model misbehaves on each WOF in `bun run proof:unit`. `3` when unset |
| `WEEF_PROOF_KEEP` | keep each run's home on disk and print its path, as `--keep` does. Unset removes the runs when the suite ends |

## The laws every run owes

* A graph is refused at launch only for a `rework` edge.
* Every node leaves a row, unless a `where` took it out. A child that never started was turned away by
  a precondition or by its wave's quorum, and by nothing else.
* A child's row carries the answer its conversation ended on. An answer its schema refuses never commits
  `done`, buys exactly one correction, and is named in the refusal that follows.
* A child that was cut off never commits `done`. Its death is typed by what cut it off (turn cap, wall,
  exit), it is `partial` exactly when it left an answer that fits, and after weef ended a child nothing
  more appears in its directory.
* `max_turns` bounds every attempt. A harness that keeps the limit itself ends at it. For any other weef counts
  the replies twice a second and ends the child when it sees one too many, so a quick child may be through a turn
  later. A child dies of its cap only when it was ended there. A ceiling kills a child
  exactly when its calls exceed the number declared, in one attempt, with no answer. A child cut off at
  work is driven again as often as its author allows and no more, and the record counts every attempt.
* A child's wall bounds every attempt: it runs from the child's start and falls on time, no earlier and
  not late past a prompt's slack.
* What a child writes under a relative name lands in its own directory and nowhere else.
* A prompt's Inputs carry what its data parents committed and nothing else, and the exit handler's
  carry the run's own facts.
* An effect receipt is what the disk holds. An author is demoted, keeping its answer, exactly when a
  file it declared is unproven.
* A wave has one row per item in the list's order, is done exactly when its bar is met, and counts its
  own rows. Only a met quorum cancels a straggler, with evidence its directory confirms. The drain
  window stays open until its deadline, and an item still running when it closes is cancelled.
* Nothing settles before its parents, and nothing whose parents finished is left behind, unless it is
  the gate the run holds at. The run closes on what its rows add up to, and `result` reads its own node's row.

## What each WOF adds, and what it needs from the model

A WOF with nothing in the last column cannot end inconclusive.

| WOF | What it proves on top of those laws | Inconclusive unless the model |
|---|---|---|
| `agent-file-sha` | the bytes a child's shell reads are the bytes its directory holds, and its receipt is proven | writes `note.txt`, digests it and answers |
| `agent-relative-path` | a relative write lands in that node's directory and nowhere else in the run | writes by a relative path the file it declared, and answers |
| `answer-file` | a clean reply is the answer, whatever `answer.json` says | leaves one answer in the file and gives another in its reply |
| `caps-and-timeouts` | a turn-cap death and a wall death each name the bound they hit, the wall after the one re-drive it is owed | spends its one turn on a tool call; is still asleep when the wall falls |
| `ceiling-api-calls` | the error names the calls the child really made, a ceiling death is never re-driven, a child inside its ceiling is left alone, and one on the boundary is killed only past it | needs a second call on one node; answers inside the wide ceiling on another |
| `drain-cancel-evidence` | a straggler that ran is cancelled with evidence, and the next node is handed the aggregate | leaves an item running when the window closes |
| `echo-defaults` | a pinned param and the default tune's `by` case render into the real prompt, `defaults.schema` is the contract, and a failed `where` takes the node and its dependents out | |
| `effect-external-blocks` | a run whose authors are all done still closes failed on the one receipt that is owed | answers without a receipt on one node and with an equal one on the other |
| `effect-receipts` | one author is proven, and one is demoted for a missing file | writes the declared file on one node and not on the other |
| `fanout-items-from` | the wave is made from a committed list, each item's goal is rendered with its own item and index, and `<fan>.items` hands on the served answers | lands all three items |
| `fanout-quorum-drain` | the same cancel at `item_concurrency` 2, and the next node is handed the aggregate | leaves an item running when the window closes |
| `gate-answer` | an answer delivered to a re-opened store is the gate's record and reaches the next prompt | finishes the node before the gate |
| `gate-hold-no-default` | an expired hold with no default option keeps holding when a driver comes back to it | finishes the node before the gate |
| `gate-hold-timeout` | a hold with a default option waits its time and then releases into it, and one without keeps holding | |
| `inputs-injected` | a declared ref is the whole of a prompt's Inputs | |
| `join-terminal-vs-any` | a terminal join fails on a failed parent, and an any-join drops that leg | finishes one parent and spends the other's one turn on a tool call |
| `on-fail-abort` | the flagged death stands, its dependent never runs, and the closer names the flagger | |
| `on-fail-catch` | a fallback and `on_fail: skip` each catch a death as a skip that keeps its class, and a caught parent prunes its dependent | dies at the cap; is still asleep when the wall falls; finishes the fallback |
| `order-only-splice` | an `order_only` edge outlives a dead parent and carries no data from a finished one, and a data edge does neither | finishes one parent and spends the other's one turn on a tool call |
| `partial-blocks-descendant` | a partial blocks a plain edge, `after_partial` releases it, and so does a review whose remaining tail is empty | leaves its answer in `answer.json` and sleeps past its wall, on both producers |
| `publisher-gate` | a publisher with no proof upstream is refused before anything is spawned, and one behind a proof runs | finishes the node that mints the proof |
| `requires-unmet` | an unmet `requires` is a typed precondition that spawns nothing, on an agent and on a gate, and a met one runs | answers without the key `absent`; finishes the met lane |
| `rework-refused` | a `rework` edge is refused at the door | |
| `schema-correction` | the correction tells the child every key its answer was refused on | opens with the answer the schema refuses |
| `wait-timer-argv` | a timer holds its wait, a probe's exit code is what opens a check gate, an impossible probe times out, and a join carries every parent under its label | writes any file at all, and answers |
| `when-branch` | a gate whose `when` holds opens, one with `on_skip: pass` passes through, and one that fails prunes its lane | commits a verdict; finishes both open lanes |

A fan-out `ledger` is admitted when the run boots, before any child can write, and `weef run` makes
its run folder itself: no harness can stage the artifacts a ledger measures, so its two WOFs are not
in this suite. The ledger laws live in the tests that can stage a run folder
(`packages/core/test/ledger-artifact-path.test.ts`; the `NOT_PLAYED` list in
`packages/host/test/conformance.test.ts`).

## Adding a graph

1. Write `proof/wofs/<name>.json`: a graph the grammar admits, its goal small enough that a model
   can do its part without luck, and its waits (caps, walls, holds) short.
2. Write `proof/predicates/<name>.ts` exporting `suite = proof((e, fails, unmet) => ...)`: `needs()`
   for what the model must have done (unmet makes the run `inconclusive`), `expect()` for each law
   (a false puts the verdict at `fail`); read only `proof/evidence.ts` helpers. `answers` names the
   gates the runner releases and with what; `bindings` the `--values` a WOF takes; `redriveAfterMs`
   how long after a parked hold the suite looks again.
3. Add the compliant tape for it to `COMPLIANT` in `proof/predicates.test.ts` (the scripted harness's
   tape names each child: `node` for a solo agent, `node#i` for a fan-out item) and run
   `bun run proof:unit`. Add the tamper rows that show the new laws catch a record that lies.

A law says what weef must achieve, and it is never weakened to go green. When a graph keeps ending `inconclusive`, its law is not
being tested: make the model's part smaller, and keep the law.
