# @weefco/weef-core

weef core runs a workflow graph: steps for agents, questions for people, checks, fan-outs. It decides what should happen next and why. It starts nothing itself. An **adapter** connects it to a harness, which is whatever runs your agents.

This page is for someone who writes an adapter on core. For a harness that is a program there is a shorter way, an adapter of the host: `docs/ADAPTERS.md`. To run graphs with an adapter that exists, use `weef` (`packages/host`).

## Who does what

| Core does | Your adapter does |
|---|---|
| checks a graph and says why it refuses one | reads the graph file and shows the refusal |
| decides which step starts, waits, is skipped or is tried again | starts an agent with the prompt it is given, and ends it when told to |
| writes the prompts, reads the answers, checks them against the schema | says what the agent printed and when it ended |
| keeps time limits, token caps, quorums and deadlines | counts the tokens, if your harness knows them |
| keeps the whole run as one JSON document | stores that document |
| says when there is news for the run's owner | brings the news to a person, and the answer back |
| goes on after a crash from the last stored document | lets only one process at a time drive a run |

Core has no command, no store, no user interface, no model client and no sandbox. It does not hide your keys from an agent.

A step's **seat** is the provider and model it runs on, in `prompt.launch`; `seats(wanted)` in the adapter API below is the unrelated count of agents that may run at once.

## Try it

You need Bun 1.5.0 or newer (`curl -fsSL https://bun.com/install | bash`, https://bun.com/docs/installation), and `bun install --ignore-scripts` in the root of this repo. `examples/command-adapter.ts` is a whole adapter in one file. Its agents are any command that reads a prompt on stdin and prints an answer. Save this as `/tmp/note.json`:

```json
{ "name": "ship-note", "nodes": [
  { "id": "facts", "type": "agent", "goal": "List what changed." },
  { "id": "ok", "type": "gate", "question": "Write the note?", "options": ["yes", "no"] },
  { "id": "note", "type": "agent", "goal": "Write the note.", "after": ["facts", "ok"], "inputs": ["facts"] }
], "result": "note" }
```

```sh
bun packages/core/examples/command-adapter.ts /tmp/note-run /tmp/note.json -- echo "all good"
bun packages/core/examples/command-adapter.ts /tmp/note-run /tmp/note.json ok=yes -- echo "all good"
```

The first line runs `facts`, prints the question and ends with the verdict `held`. The second gives the answer and ends with `done`. Put your own agent's command in place of `echo "all good"` to run it with a model.

## Build an adapter

### 1. Get core

In your adapter's folder:

```sh
bun add @weefco/weef-core
```

Core ships its TypeScript sources as they are, with no build. Import from `@weefco/weef-core` only; the adapter kit in step 5 is the one other path meant for the author of an adapter.

### 2. Write a `Harness`

`drive` is the loop. You give it a `Harness`, an object with four functions:

| Member | What it does |
|---|---|
| `load()` | gives the run as it was last saved, or nothing |
| `save(run)` | stores the run. It is durable when this returns, and a reader never finds half of it |
| `send(prompt)` | starts an agent on `prompt.text` in `prompt.launch.workDir`, and returns `said()`, `ended` and `end()`; `sentAtMs` beside them says when the prompt went out, if that is later than the call |
| `probe(probe)` | runs a gate's check and gives its exit code and the end of what it printed |

These are optional:

| Member | When you need it |
|---|---|
| `rejoin()` | your agents outlive the process that started them. Without it, core asks each again, up to the run's restart limit |
| `commands(take)` | the owner may answer, stop, kill, retry or amend while the run is driven |
| `seats(wanted)` | runs share fewer agents than they could use |
| `unkept` | you serve the graph keys `repo` or `bead_close` |
| `now`, `files` | your clock or run folder is not this machine's |

What goes wrong most often:

- **One conversation per `prompt.key`.** Core corrects an agent, or asks it again, with a second prompt of the same key. Send it into the same conversation, and report the whole conversation each time, with every prompt in it as a `user` turn.
- **The model and the caps are in `prompt.launch`.** Core cannot see whether you used the model that was asked for.
- **`endedAtMs` is when the agent ended**, not when you noticed.
- **An agent that failed has a `death`.** Without one, core takes the round for complete and reads its words as the answer.
- **`inputTokens` is what one reply cost**, not a running total. What is read from a cache does not count, what is written to it does. `tokens` is everything: that, what came out of a cache and what the model wrote. An adapter that reports neither has no token caps and no `budget`.
- **A check starts `probe.file`** when there is one, with `checkPath` applied to its PATH. Agents can write to the folder it runs in.

### 3. Open the run and drive it

In TypeScript, a project that imports `@weefco/weef-core` needs the `compilerOptions` that `bun init` writes into `tsconfig.json`: `module: "Preserve"`, `moduleResolution: "bundler"`, `allowImportingTsExtensions: true`, `verbatimModuleSyntax: true` and `noEmit: true`.

```ts
import { drive, hostEnv, localFiles, open, parseGraph, trace } from "@weefco/weef-core";

const parsed = parseGraph("graph.json", text);
if ("refused" in parsed) throw new Error(parsed.refused.error);
const opening = { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } };
const made = open(parsed.graph, opening, { nowMs: Date.now(), draw: Math.random, files: localFiles(runDir) });
if ("refused" in made) throw new Error(made.refused.error);

const wanted = await drive(harness, () => made.run);   // until the run is over, or only a person can move it
const run = await harness.load();
if (run !== undefined) console.log(wanted.held ? "waits for an answer" : "over", trace(run));
```

To go on after a crash, call `drive` again with the same store. It loads the run, and does not open a new one.

### 4. Tell the owner, and take answers

`view(run)` says where every step stands. Its `notices` are what the owner should hear of: a question, a failed step, the end. After each `save`, and once when you start, send the notices whose `id` you have not sent. A question comes as soon as it is ready, also while other agents work.

An answer is a command: `{ id, do: "answer", gate, value }`. Hand it to `drive` through `commands`, at any time. `stop`, `kill`, `retry` and `amend` go the same way, and `amendment` judges a changed graph first. Keep a command until `run.receipts[id]` is in the saved run. The receipt says what it did or why it was refused.

### 5. Check it with the adapter kit

The kit runs small graphs on your adapter, kills the driver at the worst moments, and checks what is left. Write its one function `drive`, and a test that walks its list:

```ts
import { GUARANTEES } from "@weefco/weef-core/adapter-kit";
for (const { law, holds } of GUARANTEES) test(law, () => holds(MY_ADAPTER));
```

`test/adapter-kit/drive.test.ts` is the example for an adapter that uses `drive`. `packages/host/test/kit.test.ts` does it with real processes and a real kill.

The kit cannot see these, so test them yourself: a second driver is kept out, a refused graph leaves nothing behind, and `exec` commands of a dead driver are gone before they start again. Core takes no key out of the environment an adapter starts its harness with; an adapter that keeps provider keys from its harness's shell, as `adapters/pi-durable` does, tests that itself.

## When your harness owns the loop

`drive` needs a process that stays. A harness with its own durable tasks uses the functions under it: store the document, make true what `want(run)` lists, then call `next` with what has happened. The numbered rules at the head of `src/run.ts` say what you owe core then.

## What `@weefco/weef-core` exports

| To | Use |
|---|---|
| read and check a graph | `parseGraph`, `validate`, `hostEnv` |
| start a run | `open`, or `openLaunch` for a launch you have stored |
| run it | `drive`, or `want` and `next` |
| change it | `tell` with a `Command`, `amendment`, `answer` |
| show it | `view`, `detail` for one step in full, `trace` for the result |
| write a harness | `localFiles`, `checkPath`, `startCheck`, `spoke`, and the types `Harness`, `Running`, `Prompt`, `Probe`, `Turn` |

The comments on the types are the reference: `src/drive.ts`, `src/run.ts`, `src/commands.ts` and `src/view.ts`.

## Graph keys only a harness can serve

`repo`, `bead_close`, `profile`, `display_title`, `read_only`, `mode` and steps of the type `exec` mean something only where the harness acts on them. Core refuses a graph that has one, unless you say that you serve it: `open(graph, { env: { ...hostEnv(), serves: { read_only: true } }, ... })`. Serve a key only if you really keep it. `toolsets`, `include`, `fallback_models` and `rework` are refused everywhere. An adapter may resolve `include` itself, before `open`.

`caps` in the same `env` is the most that a graph may ask for: agents at once, and items of one fan-out at once. `hostEnv()` says 4 and 8. Set both higher when your machine can carry more. A graph that asks for nothing gets 4 all the same, and one that asks for more than your caps is cut to them, with a warning in what `open` returns.

## Model names

A node's `model` is `<provider>/<model>`, or a short name — a tier or an alias — that the host's model table holds. The host names that file in `WEEF_MODEL_TABLE`; `hostEnv()` reads it, and a machine that sets nothing has an empty table, so every short name is refused. The file is one JSON object, every block optional:

```json
{
  "defaultModel": "openai/gpt-4o-mini",
  "aliases": { "sol": "openai/gpt-4o-mini", "fast": "acme/mini-1" },
  "tiers": { "quick": "fast" },
  "providers": { "acme": "acme-gateway" },
  "forbiddenModels": ["acme/old-1"]
}
```

`defaultModel` is one more name the table holds, written as a provider/model id, which a graph may name like any alias. `aliases` maps a short name to its target, and `tiers` a tier name to its target; a target is a provider/model id or another name of the table, followed to its end. An alias with an empty target is refused as a dead alias, naming the file. `providers` maps each provider name a graph may write to the provider that serves it. `forbiddenModels` bans those ids in every graph, beside any `model_policy.forbidden_models` the graph sets. The unknown-model refusal lists the tiers and aliases of this table — only the ones the table has — and names `WEEF_MODEL_TABLE` as the file they come from. A file that cannot be read, is not JSON or has a block of the wrong shape refuses the command, one line naming the variable and the file.

## Graphs, and the skill that explains them

`skills/weef-graphs/SKILL.md` teaches an agent to write a graph, and `skills/weef-graphs/references/keys.md` has every key with its limits. They name no harness. Ship the folder with your adapter as it is, so that your agents read the text of the core you run, and write a skill of your own for your commands. `parity/run-fixtures/` has 65 small graphs, each with a scripted model and its result.

## Read on

`docs/ARCH.md` explains how the engine works and has the words we use. `docs/DIFFERENCES.md` lists where weef differs from hermes-workflows release 2.9.4. `CONTRIBUTING.md` has the rules for changing core.
