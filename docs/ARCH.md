# weef core

How weef core works, for someone about to change it. `docs/DESIGN.md` is the standard for the code. `docs/DIFFERENCES.md` lists where weef differs from hermes-workflows release 2.9.4.

## 1. What the engine is

weef core takes a workflow graph and decides what happens in it: which node may run, when a fan-out closes, what counts as an answer, when to retry, and how the run ended. Any harness can run it through an adapter.

It keeps the whole run as one JSON document, with five functions over it. `open` makes it from a graph. `want` lists what should exist now. `next` takes what has happened and returns the next document. `answer` puts in a person's answer. `trace` is what a person is shown.

Two more read it at any time, whether or not a driver is at work. `view` says where every step stands and what the run's owner should hear of. `detail` has one step in full.

`tell` is `next` with commands: answer a gate, also one that has not asked yet, stop the run, kill a step, retry what failed, or go on with another graph, which `amendment` judges first. A command has an id, and what became of it is stored in the run.

An adapter connects core to one harness. It stores the document, then starts what `want` lists, and reports how each thing ended. Because it stores before it acts, a killed run picks up where it stopped.

One thing drives core: the host, the package `@weefco/weef` in `packages/host`. It is for harnesses that are a program: it does all that is the same for each of them, and an adapter of it says only what is different (section 10). `@weefco/weef-pi-durable` is an adapter of the host for Pi Durable, a harness that is a library. The host has a command, `weef`; core has none: it is a library. `packages/core/README.md` says how to build another one of those, and `docs/ADAPTERS.md` how to write an adapter of the host.

The grammar came from hermes-workflows and keeps its wire names. The behaviour is weef's own, pinned by its tests.

## 2. The system map

```mermaid
flowchart TB
  subgraph ADAPTERS["Adapters: they do things"]
    HO["the host, package @weefco/weef<br/>the weef command and its MCP tool,<br/>on Claude Code, Codex, Pi, Pi Durable and Hermes"]
  end
  subgraph CORE["@weefco/weef-core: it decides"]
    FIVE["open · want · next · answer · trace<br/>view · detail · tell · amendment"]
    GR["grammar<br/>is this graph legal?"]
    ENG["engine<br/>what happens next?"]
  end
  DOC[("the run<br/>one JSON document")]
  AG["agents and gate checks"]
  DIR[("run folder<br/>answers and work files")]
  HO -->|through core's drive loop| FIVE
  FIVE --> GR
  FIVE --> ENG
  FIVE <-->|reads, returns| DOC
  ADAPTERS -->|store| DOC
  ADAPTERS -->|start, stop| AG
  AG -->|write| DIR
  ENG -->|reads| DIR
```

Core decides and adapters do. An adapter stores the document first, then starts or stops whatever `want` lists. Agents write into the run folder, and core reads their files from there.

## 3. The life of one run

```mermaid
sequenceDiagram
  participant P as person
  participant A as adapter
  participant C as core
  participant S as store
  participant W as agents and checks
  A->>C: open(graph)
  C-->>A: the run, or why it is refused
  A->>S: store the run
  loop until the run ends or is held
    A->>C: want(run)
    C-->>A: what should be running now
    A->>W: start and stop to match
    W-->>A: one ended, or a deadline is due
    A->>C: next(run, what happened)
    C-->>A: the next run
    A->>S: store it
  end
  opt held at a gate
    P->>A: an answer
    A->>C: answer(run, gate, value)
    A->>S: store it, then loop again
  end
  A->>C: trace(run)
  A-->>P: the result
```

1. **Open.** `open` checks the graph. It returns the run, or the reasons it refuses. Nothing is stored or started for a refused graph.
2. **Store, then act.** The adapter stores the run and asks `want` what should exist now. Then it makes that true: it writes the run folder's files, stops agents that are no longer listed, and starts the new ones.
3. **Wait, then ask again.** When an agent or check ends, or a deadline arrives, the adapter tells `next` what happened. Core reads the answers, closes fan-outs, decides retries and picks the nodes that can start. The run it returns is stored before anyone acts on it.
4. **Hold.** When only a person can move the run, it is held and the adapter may exit. `answer` puts the reply into the run, and the loop goes on.
5. **End.** `trace` turns the finished run into what a person is shown.

**At any time**, a UI in any process that can read the store may show the `view` of the run. The adapter reads its notices after each store and once when it starts, and sends the owner those it has not sent. A notice keeps its id, so one that a crash made it send twice can be told from a new one.

**While it runs, is held or is over**, an owner may tell the run something. The adapter keeps each command until its receipt is in the stored run, and hands it to the driver, or to a new one when none is at work. What a step had finished stands: a retry runs only what failed, and an amendment only the steps whose own work or whose predecessors changed. It is refused when it would run a finished step again that nobody edited, until its owner accepts that. A step that starts over has new prompt ids and a new conversation, and what it cost before still counts against the budget.

**After a crash**, the adapter loads the stored run and carries on with the loop. `want` still lists whatever was left undone. An agent that was lost with its adapter is asked again, up to the run's restart limit. The command of an `exec` step that was cut off is run again from its start, with all of its time: nobody can tell how far it got, so its author makes it safe to repeat. A crash only makes a run late: it ends as it would have if the adapter had paused for that long.

## 4. The module map

```mermaid
flowchart TB
  AD["an adapter"]
  subgraph CORE["@weefco/weef-core"]
    RUN["the run: open, want, next, answer, trace<br/>drive: a ready-made loop over them<br/>view, detail: a run at any time<br/>tell, amendment: what its owner wants of it"]
    LA["launch<br/>this graph, with this launch's values"]
    GR["grammar<br/>is this graph legal?"]
    MA["machine facts<br/>paths, model names, files"]
    subgraph ENG["engine: what happens next?"]
      WK["one wake of the run"]
      PL["planner"]
      FA["fan-outs"]
      AG["agents"]
      GA["gates"]
      RE["records and trace"]
    end
  end
  AD --> RUN
  AD --> MA
  RUN --> LA --> GR
  RUN --> AG & GA & WK
  WK --> PL & FA
  PL & FA & AG & GA --> RE
```

Core has three parts. The **grammar** decides whether a graph is legal, and knows nothing about runs. **Launch** turns a legal graph into this run's graph: it fills in parameters and applies the launch's settings. The **engine** decides what happens in the run.

| To find out | Read |
|---|---|
| whether a graph is accepted | `grammar/validate.ts`, which calls every rule |
| what a launch changes in a graph | `launch.ts` |
| what happens on one wake, and in what order | `next` in `run.ts`, then `engine/wakes.ts`, `run-step.ts` |
| which node may start | `engine/plan.ts`, `release.ts`, `budget.ts` |
| what a fan-out does with its items | `engine/fan-wave.ts`, `fanout.ts`, `fan-cell.ts` |
| what counts as an answer, and what as a death | `engine/answer.ts`, `harvest.ts`, `children.ts` |
| whether an agent gets another try | `engine/attempt.ts` |
| how a gate opens | `engine/gate-step.ts` |
| what a command is started with, and when its step is done | `engine/exec-step.ts` |
| what is stored | `engine/run-state.ts`, `state.ts` |
| what a person is shown of a run that is over or held | `engine/trace.ts` |
| what a UI shows of a run at any time, and what its owner is told | `view.ts` |
| what an owner can tell a run, and what of it stands then | `commands.ts`, `engine/again.ts` |

Three rules hold it together:
- **Imports point one way.** The engine may use the grammar. The grammar never uses the engine.
- **Core is handed its facts.** Only `launcher-env.ts`, `model-table.ts`, `residency-probe.ts` and `local-files.ts` read the machine.
- **Core depends on no package,** so it cannot name a harness by accident.

## 5. What must always be true

Core is handed everything it needs: the stored run, what the adapter saw, and the time. So its rules are tested in memory, over thousands of random orders. An adapter's rules are about when bytes reach a disk, so its tests kill real processes.

| Core's rule | Decided in | Test that catches a break |
|---|---|---|
| Nothing starts before what it waits on, and nothing starts twice | `release.ts`, `plan.ts` | tear: `waits-for-after`, `started-once` |
| A stored result never changes, except that a failure caught by `on_fail` becomes `skipped`, and that a command may run its step again | `plan.ts` | tear: `records-stand` |
| Every run ends, and never while an agent still runs | `plan.ts` | tear: `always-closes`, `closed-is-quiet` |
| A fan-out item's result follows the schedule, not the moment someone looked | `fan-wave.ts` | tear: `row-is-the-deadline` |
| A gate never opens early, and settles once | `gate-step.ts` | tear: `never-early`, `settles-once` |
| What counts as an answer depends on how the agent ended | `answer.ts`, `harvest.ts` | `answer.test.ts` |
| A round over a ceiling of its step is ended while it runs | `attempt.ts`, `drive.ts` | `ceilings.test.ts`, tear: `ceiling-ends-a-running-round` |
| A stored run names its version, and a build that does not know it refuses it | `run-state.ts` | `stored-version.test.ts` |
| Never more agents or items at once than the limits allow | `fan-wave.ts` | tear: `seat-width`, `item-width` |
| Where runs share seats, no agent is asked without one, and the wait for it is no part of its time limit | `attempt.ts` | tear: `a-seat-before-a-prompt`, `ends-once-there-are-seats` |
| The time limit of an agent counts from when its prompt went out, however long the driver took to send it | `attempt.ts`, `drive.ts` | `drive.test.ts`, tear: `full-wall` |
| A step that declares files is not done until they are proven | `declared-effects.ts` | `run-rules.test.ts`, `declared-effects.test.ts` |
| A graph uses only the harness keys that the harness says it serves, and a step whose promise the harness finds unkept has failed | `launch.ts`, `declared-effects.ts` | `harness-keys.test.ts` |
| A run finishes on the settings it started with | `run-state.ts` | `attempt-laws.test.ts` |
| The view agrees with the run at every store, and a notice keeps its id | `view.ts` | `view.test.ts` |
| A command is carried out once, and a run that was stopped, killed, retried or amended ends as a clean run of its last graph | `commands.ts`, `again.ts` | `commands.test.ts`, tear: `told-once-and-kept`, `can-still-be-done` |
| The command of an `exec` step is ended as soon as nobody wants it, and never runs beside an earlier start of it | `run.ts`, `drive.ts` | `exec.test.ts`, tear: `told-once-and-kept` |

| Adapter's rule | Test that catches a break |
|---|---|
| A store happens completely or not at all, and what a crash left undone is done again | adapter kit, laws 1 and 2 |
| A cancelled agent's words and files are read before it is stopped | adapter kit, law 4 |
| An agent is stopped at its time limit | adapter kit, law 6 |
| A wake reads the clock before it looks at a round, so an answer that came in time is never taken for a late one | the adapter's own tests |
| A gate's check starts the file the door judged, and no program from the run folder | adapter kit, law 11 |
| The command of an `exec` step that a dead adapter left is gone before it is started again | the adapter's own tests |
| One process at a time writes a run | the adapter's own tests |
| An adapter that keeps provider keys from its harness's shell keeps them from every command of an agent (as `adapters/pi-durable` does) | the adapter's own tests |
| A refused graph leaves nothing behind | the adapter's own tests |

## 6. How it is verified

Run these in a clone. Each prints what it found and exits non-zero on a failure:

| Command | What it checks |
|---|---|
| `bun run check`, `bun run lint` | the types, that core imports no package, and Biome's rules |
| `bun run test` | the rules and the commands, with real kills |
| `bun run tear`, `bun run tear:system` | the rules of section 5 in random order, in memory and over real processes |
| `bun run snapshot` | what weef says and writes, against the recorded baselines |
| `bun run proof:unit`, `bun run proof -- --on <harness>` | the proof suite's own laws on a scripted harness, and whole graphs on a real model (`docs/PROOF.md`) |

`.github/workflows/ci.yml` runs all but the last on every pull request, and the tests of the host and the adapters again on macOS. `.github/workflows/nightly.yml` runs `tear` and `tear:system` with more rounds a day, and the whole suite with `GAUNTLET_DEEP=1`, which draws many more graphs. A new adapter is checked with the adapter kit in `packages/core/test/adapter-kit/`.

## 7. Changes that need a second edit

Section 4 says where a thing is decided, and section 5 which test guards it. These changes need a second edit too:

| Change | Also change |
|---|---|
| A grammar key or rule | a graph in `packages/core/test/recorded/mutations/` and its verdict in `verdicts.jsonl` there |
| The words of a refusal, a command's output, or an agent's prompt | the recorded files in `packages/host/test/snapshot/baseline/` |
| The shape of the stored run | raise `STORED_VERSION`, and keep reading the old shape |
| What an adapter must do | the rules at the top of `run.ts`, and the adapter kit |

## 8. Known limits

- `toolsets`, `include`, `fallback_models` and `rework` pass `validate` and are refused at launch. So are `repo`, `bead_close`, `profile`, `display_title`, `read_only`, `mode` and a step of the type `exec`, unless the harness serves them.
- A graph cannot loop back to an earlier step. Launch it again instead.
- Tokens are counted. Money is not.

## 9. The words

| Word | Meaning |
|---|---|
| **WOF** | one workflow graph, as JSON, in the `wf/1` grammar |
| **node** | one step: an agent, a gate, an echo, a join, or an `exec`, which runs one fixed command and no model |
| **run** | one execution of one WOF, kept as one JSON document |
| **launch** | the settings a run starts with and keeps |
| **adapter** | the code that connects core to one harness |
| **driver** | the process that is running a run right now |
| **wake** | one call to `next` |
| **round** | one prompt to an agent, until it ends |
| **fan-out** | one node, run once for each item |
| **quorum** | how many items must answer before a fan-out may close |
| **drain window** | the extra time the other items get after that |
| **straggler** | an item still running in that window |
| **held** | nothing can move until a person answers |
| **owner** | the person or session that started a run |
| **view** | where every step of a run stands now |
| **notice** | one thing the owner of a run should hear of |
| **command** | one thing the owner tells a run, and its **receipt** what became of it |
| **verdict** | how a run ended: `done`, `partial`, `failed` or `stopped` |
| **declared effect** | a file or outside change a step must leave behind |
| **harness key** | a graph key that only a harness can serve, such as `repo` |
| **seat** | the right of one agent to work, where a harness has fewer than its runs could use |
| **door** | a thin entry point that turns argv and files into calls: `cli.ts` in the host, `launch.ts` in core |

## 10. The host

The host, the package `@weefco/weef`, runs graphs on any harness that is a program which takes a prompt and prints what it does. Everything that is the same for such harnesses is in it: where runs are kept, the process that drives one, the processes of its agents, shared seats, commands and who allowed them, saved graphs, news for the session that asked, the `weef` command and the MCP tool.

```mermaid
flowchart TB
  P["a person"] -->|weef| V
  S["a session of any harness"] -->|MCP| V
  V["verbs"] -->|start, tell| D["one driver process for each run"]
  V -->|read| ST[("~/.weef/runs/&lt;id&gt;")]
  D <--> ST
  D --> C["@weefco/weef-core drive"]
  D -->|one program for each prompt| A["adapter: claude · codex · pi · pi-durable · hermes"]
  D -->|news, when the harness can take it| S
```

An adapter says how its program is started and what its output means. What only some harnesses have it may add: sessions that can be spoken to, a home that a run keeps, books on what was used, and a word on what cannot start. `packages/host/src/adapter.ts` is all of it, `docs/ADAPTERS.md` says how to write one, and `packages/host/test/laws.ts` holds an adapter to it, on recorded output and on the command lines that its harness takes. The adapters for Claude Code, Codex, Pi, Pi Durable and Hermes are in this repo.

| To find out | Read in `packages/host/src/` |
|---|---|
| what a client can ask | `request.ts`, then `verbs.ts` |
| how a run starts, and what refuses it | `launch.ts` |
| what drives it, and what starts the next driver | `driver.ts` |
| how an agent is started, found again, counted and ended | `rounds.ts` |
| who ends what agents leave running in their harness | `left.ts` |
| what a run is on disk | `store.ts`, `places.ts` |
| which commands may run, and what they get | `approval.ts`, `exec.ts` |
| who hears of what, and when | `news.ts`, and `tell.ts` for a session that can be spoken to |
| how a text gets to an agent | `steer.ts` |
| one graph for each of many items | `dispatch.ts` |
| the saved graphs, and those that ship in `packages/host/library/` | `library.ts` |
| what a program that draws the runs can look at | `watch.ts` |
| who may work when too many want to | `seats.ts` |

| The host's rule | Test that catches a break |
|---|---|
| Core's rules for an adapter | `kit.test.ts`: the adapter kit over real drivers and kills |
| An agent outlives its driver, and none is started twice | `host.system.ts`: `an-agent-starts-once`, `rounds.test.ts` |
| Its owner hears each piece of news, once, whether he asks or is told | `host.system.ts`: `news-is-told-once`, `always-finishes`; `talk.test.ts` |
| A text to a step is read once | `host.system.ts`: `always-finishes`; `talk.test.ts` |
| What a command left in the background lives on, and a command at work does not | `cli.test.ts`, `exec.test.ts` |
| What an agent left in its harness is ended once weef has cut it off or stopped its run, or is named, whenever a driver dies | `host.system.ts`: `a-stopped-run-is-quiet`, `always-finishes`; `left.test.ts`, `adapters/hermes/test/left.test.ts` |
| The command of an `exec` step and the check of a gate run only when somebody allowed exactly that one | `exec.test.ts`, `cli.test.ts`, `mcp.test.ts` |
| A check gets the variables that the yes to it names, and a later yes takes none away | `approve-env.test.ts` |
| A run is over when nothing of it is at work | `host.system.ts`: `a-stopped-run-is-quiet`, `cli.test.ts` |
| Never more agents at work than there are seats, and nobody waits for ever | `seats.tear.ts`, `seats.test.ts` |
| What a step asks of its harness is done or refused | `laws.ts`, on each adapter |

What it does not do:
- All steps of a run are on one harness. A step cannot name another.
- `/proc` on Linux, and one `ps` elsewhere, tell it which processes live, so it runs on Linux and macOS only. A stream file that a command left open under a name that has no folder any more is found by its path with `lsof` there, and one that a program renamed out of that path is missed.
- The yes to a command is a question to a person, and no wall. An agent with a shell can run any command itself, and `weef run --approve` too.
- An agent gets the environment of whoever started the run, less the variables that name a session. A harness finds its own keys there, so weef takes none out.
- A step with `read_only` on Codex runs without the owner's `config.toml`: no other switch leaves out an MCP server that he has approved beforehand.
- A run whose driver died stands `interrupted` until a verb of the owner moves it. An agent may not stop, kill, amend, retry or release the run it belongs to, nor one above it in the chain of runs that started it (`verbs.ts`).
