# Contributing to weef

## What to install

- Bun 1.5.0 or newer, on Linux or macOS: `curl -fsSL https://bun.com/install | bash`.
- Once for each clone or worktree: `bun install --ignore-scripts`. Give each worktree its own install: a linked `node_modules` runs
  another checkout's core.
- Once for each clone: `bunx lefthook install`, which runs the types and Biome before each push.
- Python 3 as `/usr/bin/python3`, for the snapshot, which has graphs that name it, and for the tests that compare with
  hermes-workflows, whose graph language weef speaks.

## Running the checks

| Command | What it runs | Takes about |
|---|---|---|
| `bun run check` | the types, with `tsc` | 2 s |
| `bun run lint` | Biome | 1 s |
| `bun test --timeout 300000 ./<file>` | one test file. Without `--timeout` Bun ends a test after 5 s | seconds |
| `bun run test` | the whole suite | 4 minutes on four cores |
| `bun run snapshot` | what weef says and writes, byte for byte, against the recorded baselines | 3 s |
| `bun run parity` | the verdict on some 800 graphs, against that of hermes-workflows | 1 s |
| `bun run tear` | the engine under any order of events | 3 minutes |
| `bun run tear:system` | real `weef` processes, killed in any order | 1 minute |
| `bun run proof:unit` | the laws of the proof suite, on a scripted harness | 90 s |
| `bun run proof -- --on <harness>` | the same laws on a real model, with your own login (`docs/PROOF.md`) | 2 to 10 minutes |

CI runs all of them but the last. Before you push, run the types, Biome and the test files of what you changed. `tear:system` needs
user namespaces, which some Linux systems turn off. Some tests run only with `GAUNTLET_DEEP=1`, and those that compare with a newer hermes-workflows want its
folder in `WEEF_REF`; the suite reports them as skipped.

## Layers

`packages/core` is `@weefco/weef-core`, the product: the grammar, then the pure engine. It names no harness and depends on no package.
`packages/host` is the host, the package `weef`: what a machine needs to run graphs on any harness, with the `weef` command and its MCP tool; it
names no harness either. `adapters/claude`, `adapters/codex`, `adapters/pi`, `adapters/pi-durable` and `adapters/hermes` are its adapters and import
nothing of ours but the host. A
file imports its own layer or a lower one, and only through the `exports` in that `package.json`; tests, `proof/` and `parity/` take a file by its path. The planner and the steppers are
functions: data in, data out. `tsc` compiles core with nothing to import, and Biome refuses a package that is not declared.

## Code

- `docs/DESIGN.md` judges a change: deep modules with small interfaces, one owner for each decision, parsing at the boundary,
  exports only for real callers. `docs/ARCH.md` says what the code is and the words it uses.
- Use the standard tool, never build one: Biome for lint and format (`biome.jsonc`), `tsc` for types, lefthook for hooks
  (`lefthook.yml`). A rule that matters is a config line of one of those tools or a test of the engine's behaviour.
- Where code holds a timer, a race, a clean-up or a typed refusal, use Effect. weef is on version 4, which is newer than most
  examples: import `effect/<Module>` and never `effect`, which is slow to load; when in doubt, read `node_modules/effect/src`;
  test with `node:test`; and refuse with `Refused` in the host, which carries the exit code and what the
  reader is told.
- A function earns its place by what it hides. A one-caller function that only names the caller's next step is inlined.
- A comment states a contract, an invariant or a reason. It never tells where the code came from.

## Tests

A fix ships with a test that fails without it. New tests are end-to-end or property-based: they run the real thing, which is the
command, the driver, the adapter on recorded output, or a whole graph through core. Never skip, weaken or delete a test to get a
change through; fix a flaky test at its root.

A change to the order of events — wakes, reaps, retries, gates, locks, kills — needs a test that can reach it: extend a
`packages/*/test/*.tear.ts` file, or a `packages/host/test/*.system.ts` one for real processes. Plant a bug to see the test fail, and
never commit it.

## Pull requests

A pull request does one thing, and anything else you find goes in an issue or a pull request of its own. The title says what is so, in
the form of a commit title. The body says why, what changed and what you ran. A maintainer reviews and merges it, and a merge
needs a green suite. A contribution comes under the MIT licence of the project (`LICENSE`).

## Releases

A release is a GitHub release on this repository, not a fork, whose tag is a version: `v0.1.0` for the first. Publishing it
runs `.github/workflows/publish.yml`, which packs the seven packages with that version and sends each to npm from the
environment `npm` with trusted publishing; a version with a suffix such as `v0.1.0-rc.1` goes out under the npm tag `next`, else
`latest`. The first version of each package is published by hand once, because npm takes the trusted publishing setting only
for a package that already exists.
