# weef

weef runs workflow graphs of agents. A graph is one JSON file: steps for agents, questions for people, checks, fan-outs, and what waits for what. weef checks the graph before anything starts, runs it, tries again what may be tried again, and goes on after a crash.

## What it is for

Use weef for a job of more than one prompt: steps that wait for each other, a yes from a person in the middle, a fan-out over a list, a check that must pass, a step that must leave a file behind, or a run that has to outlive the terminal that started it. Every state is stored before the next act, so a run that a crash or a reboot stopped goes on where it stopped, once it is [started again](#after-a-crash-or-a-reboot).

Do not use weef for one question to one model, or for a conversation you have by hand: your harness does that by itself. weef costs a file to write and a command to learn, and it pays that back only when the job has more than one step, or more than one person, or has to survive.

## What it needs

Bun 1.5.0 or newer, on Linux or macOS. Bun installs with `curl -fsSL https://bun.com/install | bash` (https://bun.com/docs/installation). One of the harnesses below, with its adapter and your login for it. The adapters were tried against Claude Code 2.1.358, Pi Durable 1.12.0 and Hermes Agent 1.0.3; the recordings of the Codex CLI and the Pi coding agent do not pin a version. What an adapter reads is what its harness prints or takes at that version.

## Install

```sh
bun add -g weef @weefco/weef-claude
weef harnesses                    # the adapters that weef has found
```

The second package is the adapter of your harness: `@weefco/weef-claude`, `@weefco/weef-codex`, `@weefco/weef-pi`, `@weefco/weef-pi-durable` or `@weefco/weef-hermes`. Take as many as you have harnesses.

## A first graph

Save this as `graph.json`. One agent writes a sentence, you say whether it is worth a translation, and another agent translates it if you say yes:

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

Run it on the harness that you have, `claude`, `codex`, `pi`, `pi-durable` or `hermes`:

```sh
weef run graph.json --on claude                   # prints the id of the run, and returns
weef wait <run> --detail                          # until it asks you something
weef release <run> ok yes                         # answers the question
weef wait <run>                                   # until it is done
```

The last reply names the translation under `result`. Every step's answer is in `~/.weef/runs/<run>/run/nodes/<step>.json`, under `output`; the replies name the file too. The run goes on in the background, also when your terminal or session is gone. weef finds the adapters that are installed beside it by itself; one from elsewhere is added once, with `weef harnesses --add <module>`. `pi-durable` has no default model, so it needs a `--model` as well.

`weef list` shows the newest 50 runs, and every older one that is not over. A run that failed or is done is off the list once 50 newer ones are there: `more` counts it, and `--limit 200` shows it.

`weef --help` lists every verb, what each is for and the exit codes; `weef <verb> --help` shows the words and options of one verb. All state is in `~/.weef`, or in `WEEF_HOME`; its `config.json` holds the harnesses, extra arguments for each (`args`), the harness to use when none is named (`on`), how many agents of all runs may work at once (`seats`), and how many seconds apart agents start (`paceS`).

### After a crash or a reboot

What drives a run dies with the machine, and the run then stands `interrupted` in `weef list`. Nothing of it is lost, and nothing moves it by itself: `weef wait <run>` starts it again, and `weef tick` does so for every run that has stopped like that. For a machine that should do it alone, [`docs/RUNNING.md`](docs/RUNNING.md) has a timer that calls `weef tick` every minute, for systemd, launchd and cron.

### From a session of your harness

A session of Claude Code or Codex uses weef through MCP. The server is `weef mcp`, on stdio:

```sh
claude mcp add --scope user weef -- weef mcp
codex mcp add weef -- weef mcp
```

The session that starts a run owns it, and hears its news in the reply to its next call, or at once on a harness whose sessions can be spoken to. The agents of a run may be of another harness than that session.

## The harnesses

- **Claude Code**: [`adapters/claude`](adapters/claude) (`@weefco/weef-claude`).
- **Codex**: [`adapters/codex`](adapters/codex) (`@weefco/weef-codex`).
- **Pi coding agent**: [`adapters/pi`](adapters/pi) (`@weefco/weef-pi`). One file, the shortest ordinary adapter to read.
- **Pi Durable**: [`adapters/pi-durable`](adapters/pi-durable) (`@weefco/weef-pi-durable`). A harness that is a library; see [`adapters/pi-durable/README.md`](adapters/pi-durable/README.md).
- **Hermes Agent**: [`adapters/hermes`](adapters/hermes) (`@weefco/weef-hermes`). The plugin that gives its sessions weef is not published yet.
- **Another harness**: if it is a program that reads a prompt on stdin and prints what it does, write an adapter of the host: [`docs/ADAPTERS.md`](docs/ADAPTERS.md). If it is a library, write one on core: [`packages/core/README.md`](packages/core/README.md).

To write a graph, read [`packages/core/skills/weef-graphs/SKILL.md`](packages/core/skills/weef-graphs/SKILL.md), a skill for agents that people can read too. `packages/core` (`@weefco/weef-core`) is the grammar and the engine: it names no harness and depends on no package. `packages/host` is the package `weef`, the host: it runs graphs on any harness that is a program, and has the command and the MCP tool.

## What weef may do on your machine

weef runs the agents of your harness with your rights, your environment and your keys, and nobody asks before a tool of one of them runs. A graph with commands of its own, in `exec` steps or in the checks of gates, starts only once someone allows exactly those commands by `--approve` or by answering the question weef puts to an MCP client; that is a check and not a wall. [`SECURITY.md`](SECURITY.md) says what weef is not and how to report a hole.

weef itself sends nothing anywhere: no telemetry, no update check, no call to a service of ours. On Hermes Agent its adapter talks to the local gateway of your Hermes; everything else that reaches the network is an agent running through your harness and your keys.

## Variables

These are set in the environment of the `weef` process. The ones weef sets for its own agents, commands and checks are not here: `WEEF_RUN`, `WEEF_SEAT`, `WEEF_RUN_DIR` and `WEEF_RUN_ID`.

| Variable | What it does |
|---|---|
| `WEEF_HOME` | the folder of all of weef's state. `~/.weef` when unset |
| `WEEF_SHELF` | the folder whose graphs are `general/<name>`. The graphs that ship with the host when unset |
| `WEEF_MODEL_TABLE` | a file of the model names this machine offers: `{defaultModel, aliases, tiers, providers, forbiddenModels}`, every block optional. An empty table when unset |
| `WEEF_MAX_DEPTH` | how deep a run started inside a run may go. `3` when unset |
| `WEEF_ARGV_STABLE_ROOTS` | `:`-separated folders whose programs a gate's check may name. Replaces `~/.local/bin` and the folders of the adapter when set; those when unset |
| `WEEF_PI_BASE_URL`, `WEEF_PI_API_KEY_ENV`, `WEEF_PI_MODELS`, `WEEF_PI_CONTEXT_WINDOW`, `WEEF_PI_MAX_TOKENS`, `WEEF_PI_REASONING` | the endpoint of an `openai-compatible` model of `pi-durable`: its address, the name of the variable that holds its key, the ids it serves, and optionally its context window, its largest answer and whether it takes a reasoning level. See [`adapters/pi-durable/README.md`](adapters/pi-durable/README.md) |
| `WEEF_HERMES_BIN` | the Hermes Agent program itself. `hermes` on the `PATH` when unset |

A 0.x release may change commands, output and keys, and says so in its notes. From the first release on, a newer weef reads the runs of an older one.

## Develop

```sh
git clone https://github.com/weefco/weef.git && cd weef
bun install --ignore-scripts   # once per clone
bun run check                  # types
bun run lint                   # Biome
bun run test                   # the whole suite
bun test --timeout 300000 <file>   # one test file
```

The command of a clone is the file `packages/host/src/cli.ts`, which starts itself and finds the adapters of the clone.

Python 3 as `/usr/bin/python3` is needed for the snapshot and the tests that compare with hermes-workflows. [`CONTRIBUTING.md`](CONTRIBUTING.md) holds the contributor rules, `docs/ARCH.md` explains how the engine works, and `docs/DIFFERENCES.md` lists where weef differs from hermes-workflows release 2.9.4. `.github/workflows/ci.yml` is what a pull request is judged by: the types, Biome, the recorded baselines, the whole suite, both `tear` suites, and the tests of the host and its adapters again on macOS. It merges when each of them is green.

## Security

[`SECURITY.md`](SECURITY.md) says how to report a vulnerability and what weef is not.

## License

MIT. See [`LICENSE`](LICENSE).
