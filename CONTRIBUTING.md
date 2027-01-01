# Contributing to weef

## What to install

- Bun 1.5.0 or newer, on Linux or macOS: `curl -fsSL https://bun.com/install | bash`.
- Once for each clone or worktree: `bun install --ignore-scripts`. Give each worktree its own install: a linked `node_modules` runs
  another checkout's core.
- Once for each clone: `bunx lefthook install`, which runs the types and Biome before each push.
- Python 3 as `/usr/bin/python3`, for the snapshot, which has graphs that name it.

## Running the checks

| Command | What it runs | Takes about |
|---|---|---|
| `bun run check` | the types, with `tsc` | 2 s |
| `bun run lint` | Biome | 1 s |
| `bun test --timeout 300000 ./<file>` | one test file. Without `--timeout` Bun ends a test after 5 s | seconds |
| `bun run test` | the whole suite | 4 minutes on four cores |
| `bun run snapshot` | what weef says and writes, byte for byte, against the recorded baselines | 3 s |
| `bun run tear` | the engine under any order of events | 3 minutes |
| `bun run tear:system` | real `weef` processes, killed in any order | 1 minute |
| `bun run proof:unit` | the laws of the proof suite, on a scripted harness | 90 s |
| `bun run proof -- --on <harness>` | the same laws on a real model, with your own login (`docs/PROOF.md`) | 2 to 10 minutes |

CI runs all of them but the last, and `packages/host` and `adapters` again on macOS. For a change to `.md` files alone it leaves out macOS, `tear` and `tear:system`. Before you push, run the types, Biome and the test files of what you changed. `tear:system` needs
user namespaces, which some Linux systems turn off. With `GAUNTLET_DEEP=1` the tests on generated graphs draw many more of
them, as the nightly run does.

## Layers

`packages/core` is `@weefco/weef-core`, the product: the grammar, then the pure engine. It names no harness and depends on no package.
`packages/host` is the host, the package `@weefco/weef`: what a machine needs to run graphs on any harness, with the `weef` command and its MCP tool; it
names no harness either. `adapters/claude`, `adapters/codex`, `adapters/pi`, `adapters/pi-durable` and `adapters/hermes` are its adapters and import
nothing of ours but the host. A
file imports its own layer or a lower one, and only through the `exports` in that `package.json`; tests take a file by its path. The planner and the steppers are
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
the form of a commit title. The body answers the first three questions of the next section, and then says what changed and what you
ran. A maintainer reviews and merges it, and a merge needs a green suite. A contribution comes under the MIT licence of the project
(`LICENSE`).

## How a pull request is judged

Whether weef should have the change is decided before anybody reads the code. The reviewer takes the first three questions in this
order, from the title, the body and the list of changed files. At the first no the review stops. The answer then gives the reason, and
says what would fit instead if something would. This holds for every pull request, a fix and a maintainer's own included. For a small
fix one sentence for each question is enough.

1. **Does it make sense for weef?** weef lets agents write the workflow for a long job themselves, runs it, reports on it while it runs,
   and keeps it for another time. All harnesses on a machine share the same workflows and the same engine. The change has to serve that,
   and somebody has to need it now. Say who that is and what goes wrong for them today. A graph or a run that works today and would
   break is a strong reason, for a change or against one. That another tool does it in some way is no reason by itself.
2. **Is it in the right layer?** A change goes into the outermost place that can hold it: a graph or a harness's own plugin before the
   adapter, the adapter before the host, and the host before core. Everything else rests on core, so core should change least, and a
   change there needs the best reason. Often core only has to hand out a fact, and the decision can stay outside.
3. **Does its design follow `docs/DESIGN.md`?** Look at what grows: exports, parameters, keys of a graph, fields of a reply or of a stored
   run, cases that a caller has to handle. Ask which module owns the decision, and whether a smaller form would do. Names, replies, exit
   codes, stored runs and what a graph means are hard to take back after a release, so a change to them needs the strongest case.

Then comes the code: whether it is right, whether its tests fail without it, and whether CI is green. Code that works is no reason to
merge a change that fails one of the first three questions. If you think that an answer is wrong, show a case that it misses: a graph, a
command or a run.

## Releases

A release is a GitHub release on this repository, not a fork, whose tag is a version: `v0.1.0` for the first. Publishing it
runs `.github/workflows/publish.yml`, which packs the seven packages with that version and sends each to npm from the
environment `npm` with trusted publishing; a version with a suffix such as `v0.1.0-rc.1` goes out under the npm tag `next`, else
`latest`. The first version of each package is published by hand once, because npm takes the trusted publishing setting only
for a package that already exists.
