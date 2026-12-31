# weef

weef runs workflow graphs of agents on the harness you already have: Claude Code, Codex, Pi or Hermes Agent. A graph is one JSON file: steps for agents, questions for people, checks, fan-outs, and what waits for what. weef checks it before anything starts, runs it in the background, and goes on after a crash.

```sh
bun add -g weef @weefco/weef-claude
weef run graph.json --on claude
```

The second package is the adapter of your harness: `@weefco/weef-claude`, `@weefco/weef-codex`, `@weefco/weef-pi`, `@weefco/weef-pi-durable` or `@weefco/weef-hermes`. weef needs [Bun](https://bun.com/docs/installation) 1.5.0 or newer, on Linux or macOS.

- [Install it and run a first graph](https://github.com/weefco/weef#readme)
- [Write a graph](https://github.com/weefco/weef/blob/main/packages/core/skills/weef-graphs/SKILL.md)
- [Keep runs going: timers, crashes, exit codes](https://github.com/weefco/weef/blob/main/docs/RUNNING.md)
- [Write an adapter for another harness](https://github.com/weefco/weef/blob/main/docs/ADAPTERS.md)
- [What weef may do on your machine](https://github.com/weefco/weef/blob/main/SECURITY.md)
