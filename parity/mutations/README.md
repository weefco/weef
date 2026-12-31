# parity/mutations — recorded wf/1 mutation corpus

Recorded data, not a build artifact: every file here is what the reference answered when the corpus
was recorded, and the recordings are played back, never made again. `bun run parity` replays the
committed records at this head — `packages/core/test/validate-probes.test.ts` one mutation at a
time, `parity/validate-diff.ts --mutations` as the whole-corpus run with the per-field report — and
`agree` is true for all 798 records. Nothing in CI regenerates this directory.

Every graph here mutates the wf/1 grammar (hermes-workflows 1.4.11, commit `74a5e0bbfce3`), and
every verdict came from the reference validator itself: `wf.py validate --json` under the recipe in
`parity/gen/recipe.py` (`env -i`, empty HOME/HERMES_HOME, `WF_ARGV_STABLE_ROOTS`, PATH=/usr/bin:/bin,
`/usr/bin/python3 -s -B`, TZ=UTC, PYTHONHASHSEED=0, cwd in the pinned TMPDIR).

- `<id>.json` — one mutation per file: a graph dict, or raw file bytes for the malformed-JSON /
  oversize-envelope cases.
- `verdicts.jsonl` — one record per mutation: `{id, row, rule, expected, agree, exit_code, envelope}`.
  `row` is the grammar row the mutation belongs to; `expected` ∈ accept | reject | warn | exit2
  (intended) or record (harvested, verdict-only); `agree` is intent vs reference and is true for all
  798. Env-dir paths are scrubbed to `<PINNED-ENV>`.

Counts: 798 verdicts — 142 accept, 286 reject, 7 warn, 3 exit2 (438 synthetic: 145 distinct grammar
rows, 133 of them with at least one accept and nine with two, including `agent.on_fail`, plus one
minimal graph per validate-exercisable rejection rule) + 360 recorded graphs AST-harvested from the
reference's own `tests/*.py` (deduped by canonical bytes; source test:line in `rule`).

## Adding a mutation

There is no recorder here: the verdict goes in by hand and is read by a person. Write `<id>.json`
(the graph, or the raw bytes), run the reference's own `wf.py validate --json` over it once under
the recipe above, and add the line to `verdicts.jsonl` — `expected` is what the mutation is meant to
prove, `envelope` the reference's answer, and `agree` true only when a person has read that answer
against the intent. Then replay: a record whose replay disagrees with weef fails. The replay
compares the accept/reject verdict and the SET of (node, field) pairs (the
message text is free) — for exit2 records the fact of refusal at the same byte ceiling.
