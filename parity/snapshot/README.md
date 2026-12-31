# snapshot — the byte-level behavior net

`bun run snapshot` compares current behavior, byte for byte, against `parity/snapshot/baseline/`;
`bun run snapshot -- --write` re-records it. It is stricter than the validator's parity check,
which compares only `(node, field)` sets.

Rows come from public surfaces only: core's `validate` and `parseGraph`, the launch door's
`materialize`, a run in memory (`packages/core/test/support/simulate.ts`), and the `weef` command
with the scripted harness. A validate or prompt row starts no process. Recorded run traces live
in `parity/run-fixtures/<name>/trace.json` (`parity/README.md`).

## What is captured (`baseline/<file>.jsonl`, one item per line, payload-keyed)

| file | item | content |
| --- | --- | --- |
| `validate.jsonl` | one graph | the door of core's answer: accepted with `warnings` and `resolvedRoutes`, or every refusal row (`node`, `field`, `msg` in emitted order, duplicates kept) for `parity/mutations`, `proof/wofs`, `parity/run-fixtures` and `packages/core/test/fixtures/*.json`, including files that are not JSON or hold no graph |
| `prompts.jsonl` | fixture/segment/round | each prompt text weef writes to an agent in the recorded runs, from a run in memory over the fixture's tape |
| `launch.jsonl` | case/input | the launch door's `materialize` outcome: accepted envelope or refusal rows |
| `cli.jsonl` | case | exit code, stdout and stderr per step of a fixed set of `weef` invocations, each in a `WEEF_HOME` of its own with the scripted harness; a held run's status, questions, release and the wait after it included |

## The scrub list

`scrub.mjs` is the only normalization and holds each rule with its reason: `<TMP>` scratch paths,
`<REPO>` the checkout path, `<RUN>` a run id, `<WALL_S>` a released gate's measured wait,
`<ITEM_MS>` a consolidate item duration, and host probe warnings dropped. They apply to captured
and baseline bytes alike; JSON payloads have recursively sorted keys and stable float spelling.

## The rule for a refactor PR

A refactor PR keeps the snapshot identical, or lists every changed item and its reason in the
description. Re-record deliberately with `bun run snapshot -- --write` and commit the baseline
diff on its own. Two `--write` runs must produce byte-identical baselines.
