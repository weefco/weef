# @weefco/weef-hermes

The adapter by which [weef](https://github.com/weefco/weef#readme) runs agents on Hermes Agent.

```sh
bun add -g @weefco/weef @weefco/weef-hermes
weef run graph.json --on hermes
```

This package is the adapter only. It starts each agent with `hermes chat`, reads what the agent said and used, and sends the news of a run to the Hermes session that started it.

The plugin for Hermes Agent, with the tool `workflow` and the view of the runs in the desktop app, is a project of its own: [hermes-workflows](https://github.com/jacobhausler/hermes-workflows), which moves to weef with its version 3.0. It uses this adapter and has none of its own.

Two things need that plugin:

- A step with `read_only`. The plugin keeps the agent to reading. Without it, weef refuses the step before the run starts.
- The check of a `provider` name before the run starts. Without the plugin, a name that Hermes Agent does not know shows only when the step fails.

A program that shows runs can read what Hermes Agent kept of a session with `@weefco/weef-hermes/reading`.
