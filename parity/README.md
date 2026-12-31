# parity

Recorded ground truth, plus the drivers that diff against it. Each recording is what the reference
(hermes-workflows) answered at the release `gen/recipe.py` pins: the recordings are played back
here, never made again.

- `run-fixtures/<name>/{graph,script,trace}.json` — one WOF graph, the child tape it was driven
  with, and the trace the reference wrote for it. Two lanes replay every one of them:
  `packages/core/test/run-parity.test.ts` in memory and `packages/host/test/conformance.test.ts`
  through `weef`. Both compare the whole trace as weef publishes it, prose included, by `diffRecorded`
  in `packages/core/test/support/observable.ts`, which names the two recorded positions it sets
  aside. No run is excused.
  `branch-prune-pass` and `when-gate-hold` carry the `verdict` and `runner_exit` that
  hermes-workflows v2.9.4 records, since the pinned release has no skip ledger; the rest of both
  files is the older recording. `harvest-policy-validate` and `harvest-policy-unfinished` are
  v2.9.4's whole.
- `mutations/` — the validator mutation corpus, replayed by `bun run parity`. See `mutations/README.md`.
- `oracle/` — what the reference's own pure helpers answered, replayed by `packages/core/test/oracle.test.ts`
  and `packages/core/test/partial-law.test.ts`.
- `gen/` — `recipe.py` holds the pinned commit, the interpreter and the pins every answer of the
  reference is taken under (`parity/reference.ts` reads the commit from it);
  `gen/fuzz_diff.py` records nothing, it asks weef and a reference export about each document that
  `packages/core/test/prop-validate.test.ts` generates; `gen/harvest_oracle.py` puts the reference's
  answer law to one reply at a time for the deep tier of `packages/core/test/harvest-fuzz.test.ts`.
  Each night `.github/workflows/nightly.yml` runs the deep tiers against hermes-workflows v2.9.4,
  which is not the pin.

The `answer-*` fixtures are the answer-harvest law: each tape says what the child PRINTED (`reply`,
verbatim stdout — a bare json object, prose around a trailing object, two fences, a broken fence,
plain prose) and never what the harvest found, so the recorded trace is the law's own verdict. Their
pure corners, including the shapes no graph can reach, are pinned by `packages/core/test/answer.test.ts`
against `packages/core/test/fixtures/harvest-cases.json`, which holds what the reference's
`extract_json`, `_harvest_death` and `_harvest_workdir` parse gate answered.

A fixture whose law is a TIMED one needs its pause placed on the durable lane deliberately, and the
`drain-straggler-*` set is the worked example: the straggler's pause sits PAST the node's own wall
and the drain window is wide, so it is the DRAIN that kills the child on both sides of the proof and
not the wall — and a durable straggler therefore has time to get its first sentence into the store
before the kill, which is what makes its `log_bytes` non-zero there. A pause inside the wall proves
the opposite law by accident, and a narrow window makes the two engines disagree about which guard
fired rather than about the law under test.

## Adding a graph

Nothing in this repository records a fixture: a new one is written by hand, and a person reads it.

- In `mutations/`: write `<id>.json` — the graph, or the raw bytes for the malformed-JSON and
  oversize-envelope cases — ask the reference's own `wf.py validate --json` for its answer under the
  recipe in `gen/recipe.py`, and add the record to `verdicts.jsonl`. `mutations/README.md` names the
  fields: `expected` is what the mutation is meant to prove, and `agree` says a person read the
  reference's verdict and found it that.
- In `run-fixtures/`: write `graph.json` and the child tape `script.json`, and the reference's trace
  beside them as `trace.json`, taken the same way.

In both the answer is the reference's, not a tool's guess: `bun run parity` and the replay lanes
compare weef with the recording after the file lands.

## What is not the contract

The contract between the wf/1 language and an engine is held elsewhere and is not anything recorded
under this directory: what sits here is weef's own ground truth against one recorded pin of the
reference. The shared cases of that contract run against this repository's CI too, at the commit
`contract/` pins, so a stable case that stops passing on weef turns CI red; no file below this
directory is what a language promise is made of.
