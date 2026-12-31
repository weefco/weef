# Security

## Reporting a hole

Report a vulnerability through GitHub's private vulnerability report: the **Security** tab of the repository on GitHub, then
**Report a vulnerability**. Never open an issue for one. Say which version you ran, what you did, and what happened.

## What weef is not

weef is no sandbox. It runs your harness and lets its agents work with your rights.

- An agent runs with the rights and the environment of whoever started the run, keys included. Nobody is asked before one of its
  tools runs. Claude Code (`--permission-mode auto`) and Codex (`--approve-for-me`, which keeps its shell in Codex's own
  workspace sandbox) judge by themselves what may run. Pi asks nobody. Hermes Agent goes by its own settings. Pi Durable
  (`pi-durable`) runs the tools of its agents itself, a shell among them, and keeps the provider's key out of that shell's
  environment.
- A graph is code: read it before you run one you did not write. The commands of its `exec` steps and the checks of its gates are
  shown, with the `--approve` that allows each, and need a yes before the run starts: a person at a shell gives it there, and an
  MCP client is asked to put it to one. The yes is to exactly that command: its arguments, its folder, its input and the names of
  its variables. Change any of them and the run needs a new yes. What stands in a script that the command starts is not part of
  it. The yes is a question and no wall: any process that can run weef can give it, and an agent with a shell can run any command
  itself.
- `read_only` holds as far as the harness holds it. Claude Code gets `--tools Read,Grep,Glob` and `--strict-mcp-config`, Codex
  runs in its read-only sandbox without your `config.toml`, Pi gets `--tools read,grep,find,ls`, and Hermes Agent is kept to
  reading by a plugin that is not part of this repository, hermes-workflows from its version 3.0 on. The adapter asks for it
  with `hermes weef-plugin`, in the home or profile that runs the step. Without the answer `fences: true` the step is
  refused. Pi Durable gets only its `read` tool. Arguments of your own that you gave an adapter come last, and can lift it.
- `~/.weef` (or `WEEF_HOME`) is where everything a run knows is kept, in plain text and for its owner alone: the folder is made
  `0700`, and it holds the prompts, the answers, the tool output and the values given at launch.
