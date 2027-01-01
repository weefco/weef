# weef

weef lets AI agents write their own workflows, and runs them.

An agent describes a job as a graph (a DAG) in one JSON file: the steps, and which step waits for which. A step can be an agent with a goal, a question for a person, a fan-out over a list or a command. It can also wait for a time or a check, and a condition can decide whether it runs. weef checks the whole graph before anything starts and names every mistake at once, so the agent can correct the graph itself.

Then weef runs the graph. Code decides what happens next, not a model. The engine starts each step when the steps before it are done. It asks an agent again when its provider was down, and it keeps a question open until somebody answers. It stores every state before it acts on it, so a run can take days and survive a crash.

You use it from the agent session that you already have open. Ask for something like this:

> Use weef to move every service in this repository to Node 26. First find all services and what stands in the way of each. Show me the risky ones and ask which to leave out. Then upgrade the others side by side, one agent for each service, and have a second agent review each change. Repair what the reviews reject. Wait until CI is green, and ask me before you merge.

Your agent turns this into one graph: a search, a question to you, an upgrade and a review for each service that the search finds, a repair that runs only when a review rejects something, a wait for CI, and a last question before the merge.

- **The agent writes a workflow for this one job.** It writes the graph, checks it with `weef validate` and starts it with `weef run`. The language fits on one page, [a skill for agents](packages/core/skills/weef-graphs/SKILL.md) that people can read too.
- **The run reports back.** It works in the background while the session does something else. weef tells the session when a question comes up, when a step fails and when the run is over. The session can look at every step at any time and answer a question. It can also send a text to an agent at work, or change the plan of a run that is under way.
- **You can save a workflow and use it again.** `weef save` puts a graph, or the graph of an earlier run, into your library. `weef run --from <name>` starts it again, with new values. weef also comes with [graphs to start from](packages/host/library/general/README.md), such as `general/pr-review-light` and `general/issue-triage`.
- **One install serves all your harnesses.** A harness is the program that runs an agent, such as Claude Code or Codex. weef starts agents through an adapter for each harness. [Five adapters](#the-harnesses) are ready, and you can write one for any other. All harnesses on a machine share one engine, one library and one list of runs.
- **The session and the workers are separate choices.** A Pi session can start a run whose agents are Codex or Hermes. A Codex session can start one whose agents are Pi. You can also start a run yourself in a shell and name the harness with `--on`. All agents of one run work on the same harness.
- **You can build your own client on it.** Every command prints one JSON object. `weef mcp` serves the same requests as an MCP tool, and `weef ask` takes them as JSON on stdin. A program that draws runs as they work reads them with the module `@weefco/weef/watch`.

Let your agent use weef for work that is too long or too complex for one session. That is work with many steps that depend on each other, a fan-out over dozens of items, branches that follow from a result, or approvals by a person. Save the workflows that you will need again, and every agent on the machine can run them, whichever harness it uses.

## What it needs

- Bun 1.5.0 or newer, on Linux or macOS. Install it with `curl -fsSL https://bun.com/install | bash` ([Bun's instructions](https://bun.com/docs/installation)).
- One of the [harnesses](#the-harnesses) below, and your login for it.

The adapters were tested with Claude Code 2.1.358, Codex 0.180.0, Pi 1.12.0, Pi Durable 1.12.0 and Hermes Agent 1.0.3.

## Install

```sh
bun add -g @weefco/weef @weefco/weef-claude
weef harnesses                    # the adapters that weef has found
```

The second package is the adapter of your harness: `@weefco/weef-claude`, `@weefco/weef-codex`, `@weefco/weef-pi`, `@weefco/weef-pi-durable` or `@weefco/weef-hermes`. Install one for each harness that you have.

### Add it to your sessions

Claude Code and Codex use weef through MCP:

```sh
claude mcp add --scope user weef -- weef mcp
codex mcp add weef -- weef mcp
```

A session of Pi or Hermes Agent runs the `weef` command in its shell.

The session that starts a run owns it. Over MCP, it gets the news of its runs with the reply to its next call. In a shell, it asks with `weef wait <run>` or `weef inbox`. To a session of Hermes Agent, weef sends the news at once.

## A first graph by hand

Save this as `graph.json`. One agent writes a sentence, you say whether to translate it, and another agent translates it if you say yes:

```json
{
  "name": "first",
  "nodes": [
    { "id": "sentence", "type": "agent", "goal": "Write one sentence on what a workflow graph is." },
    { "id": "ok", "type": "gate", "question": "Translate it into French?", "options": ["yes", "no"], "after": ["sentence"] },
    { "id": "french", "type": "agent", "goal": "Translate the sentence you are given into French.", "after": ["ok"], "inputs": ["sentence"], "when": "out.ok.answer == 'yes'", "skip_ok": true }
  ],
  "result": "french"
}
```

Run it on the harness that you have: `claude`, `codex`, `pi`, `pi-durable` or `hermes`.

```sh
weef run graph.json --on claude                   # prints the id of the run, and returns
weef wait <run> --detail                          # until it asks you something
weef release <run> ok yes                         # answers the question
weef wait <run>                                   # until it is done
weef save first --run <run>                       # keeps the graph in your library
weef run --from first --on claude                 # runs it again
```

The last `weef wait` shows the translation under `result`. The answer of each step is in `~/.weef/runs/<run>/run/nodes/<step>.json`, under `output`. The run goes on when you close the terminal or the session.

`pi-durable` has no default model, so give it a `--model` as well.

`weef list` shows the newest 50 runs, and every older one that is not over. `more` in its reply counts the runs that it left out, and `--limit 200` shows more of them.

`weef --help` lists every command and the exit codes. `weef <verb> --help` shows the options of one command.

All state is in `~/.weef`, or in the folder that `WEEF_HOME` names. Its `config.json` holds these settings:

- `harnesses`: the harnesses, and extra arguments for each (`args`).
- `on`: the harness to use when a command names none.
- `seats`: how many agents of all runs may work at once.
- `paceS`: how many seconds apart the agents start.

### After a crash or a reboot

The process that drives a run ends when the machine goes down. `weef list` then shows the run as `interrupted`, and nothing of it is lost. `weef wait <run>` starts it again, and `weef tick` does so for every run that stopped like this.

To have the machine do this by itself, set a timer that calls `weef tick` every minute. [`docs/RUNNING.md`](docs/RUNNING.md) has one for systemd, launchd and cron.

## The harnesses

- **Claude Code**: [`adapters/claude`](adapters/claude) (`@weefco/weef-claude`).
- **Codex**: [`adapters/codex`](adapters/codex) (`@weefco/weef-codex`).
- **Pi coding agent**: [`adapters/pi`](adapters/pi) (`@weefco/weef-pi`). This is the shortest adapter to read.
- **Pi Durable**: [`adapters/pi-durable`](adapters/pi-durable) (`@weefco/weef-pi-durable`). This harness is a library, and [its README](adapters/pi-durable/README.md) says how to set up a model.
- **Hermes Agent**: [`adapters/hermes`](adapters/hermes) (`@weefco/weef-hermes`). This is the adapter only. The plugin that gives sessions of Hermes Agent a `workflow` tool is a project of its own, [hermes-workflows](https://github.com/jacobhausler/hermes-workflows), which moves to weef with its version 3.0.

You can add another harness. If it is a program that reads a prompt on stdin and prints what it does, its adapter is one file: see [`docs/ADAPTERS.md`](docs/ADAPTERS.md). If it is a library, build on the engine: see [`packages/core/README.md`](packages/core/README.md). weef finds the adapters that are installed beside it. Add one from elsewhere with `weef harnesses --add <module>`.

The repository has the same parts. `packages/core` is the graph language and the engine, and it knows no harness and depends on no package. `packages/host` is the package `@weefco/weef`, with the command and the MCP tool. The adapters are in `adapters`.

## What weef may do on your machine

weef runs the agents of your harness with your rights, your environment and your keys. Nobody is asked before one of these agents uses a tool.

A graph can also have commands of its own, in `exec` steps and in the checks of gates. weef starts such a graph only when somebody has allowed exactly those commands, with `--approve` or by answering the question that weef puts to an MCP client. That does not stop an agent that has a shell, because it can run any command itself. [`SECURITY.md`](SECURITY.md) says more about the limits.

weef sends nothing anywhere. It has no telemetry and no update check. Only the agents reach the network, through your harness and with your keys. The adapter for Hermes Agent also talks to the Hermes gateway on your machine.

## Variables

Set these in the environment of the `weef` process. weef sets four more for its agents, commands and checks, and those are not for you to set: `WEEF_RUN`, `WEEF_SEAT`, `WEEF_RUN_DIR` and `WEEF_RUN_ID`.

| Variable | What it does |
|---|---|
| `WEEF_HOME` | the folder of all of weef's state. `~/.weef` when unset |
| `WEEF_SHELF` | the folder whose graphs are `general/<name>`. The graphs that ship with the host when unset |
| `WEEF_MODEL_TABLE` | a file of the model names this machine offers: `{defaultModel, aliases, tiers, providers, forbiddenModels}`, every block optional. An empty table when unset |
| `WEEF_MAX_DEPTH` | how deep a run started inside a run may go. `3` when unset |
| `WEEF_ARGV_STABLE_ROOTS` | `:`-separated folders whose programs a gate's check may name. Replaces `~/.local/bin` and the folders of the adapter when set; those when unset |
| `WEEF_PI_BASE_URL`, `WEEF_PI_API_KEY_ENV`, `WEEF_PI_MODELS`, `WEEF_PI_CONTEXT_WINDOW`, `WEEF_PI_MAX_TOKENS`, `WEEF_PI_REASONING` | the endpoint of an `openai-compatible` model of `pi-durable`: its address, the name of the variable that holds its key, the ids it serves, and optionally its context window, its largest answer and whether it takes a reasoning level. See [`adapters/pi-durable/README.md`](adapters/pi-durable/README.md) |
| `WEEF_HERMES_BIN` | the Hermes Agent program itself. `hermes` on the `PATH` when unset |

A 0.x release may change commands, output and keys, and its notes say so. From the first release on, a newer weef reads the runs of an older one.

## Develop

```sh
git clone https://github.com/weefco/weef.git && cd weef
bun install --ignore-scripts   # once per clone
bun run check                  # types
bun run lint                   # Biome
bun run test                   # the whole suite
bun test --timeout 300000 <file>   # one test file
```

To run weef from a clone, call `packages/host/src/cli.ts`. It finds the adapters of the clone.

[`CONTRIBUTING.md`](CONTRIBUTING.md) has the rules for a pull request and what CI checks. [`docs/ARCH.md`](docs/ARCH.md) explains how the engine works.

## Security

[`SECURITY.md`](SECURITY.md) says how to report a vulnerability.

## License

MIT. See [`LICENSE`](LICENSE).
