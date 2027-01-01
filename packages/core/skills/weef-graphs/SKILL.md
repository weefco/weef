---
name: weef-graphs
description: "Use when writing, reading or changing a weef workflow graph. The language of the graph, with examples that run."
---

# Writing a weef graph

A graph is one JSON object: a `name`, and `nodes` that wait for each other. weef starts each node once those in its `after` are done. This page is enough for most graphs. `references/keys.md` has every key, its limits and its default.

Validate a graph before you run it: a refusal names the node, the key and what is wrong, all at once. Then start it with `weef run <graph.json>` (or `weef run --from general/<name> --values '{"KEY": "VALUE"}'` for a graph on the shelf that `weef library` lists), see it with `weef status <run>`, answer a gate with `weef release <run> <gate> <answer>`, and change it with `weef amend <run>`. `weef --help` lists every verb. `weef status <run>` gives when each step began and ended (`startedAtMs`, `endedAtMs`), and `weef list` and `weef status` give when a run began, when it last changed and when it ended (`startedAtMs`, `changedAtMs`, `endedAtMs`). A run stored without them shows none.

## A graph that uses most of it

`defaults.context` is what every agent of the graph is told first; put your own repository path there in place of `/path/to/your/repo`.

```json
{
  "name": "review-and-fix",
  "result": "fix",
  "defaults": {"context": "The repository is /path/to/your/repo. Do not push."},
  "nodes": [
    {"id": "look", "type": "agent", "shape": "recon", "goal": "List the three riskiest files of the last change.",
     "schema": {"type": "object", "required": ["files"], "properties": {"files": {"type": "array", "items": {"type": "string"}}}}},
    {"id": "review", "type": "agent", "shape": "review", "after": ["look"],
     "fanout": {"items_from": "look.files", "goal": "Review {item}. Answer with the bugs you can prove.", "quorum_mode": "all"}},
    {"id": "go", "type": "gate", "after": ["review"], "question": "Fix what the reviews found?", "options": ["yes", "no"]},
    {"id": "fix", "type": "agent", "shape": "build", "after": ["review", "go"], "when": "out.go.answer == 'yes'", "skip_ok": true,
     "goal": "Fix the bugs that the reviews prove, and run the tests."}
  ]
}
```

## What an agent knows

An agent sees its `goal`, its `context`, its inputs, its work folder and the shape its answer must have. It sees nothing of your chat, and nothing of the other nodes unless it looks: its work folder is `work/<id>` in the run folder, and `nodes/<id>.json` there holds every answer. Say in the goal all that it needs.

- **`after`** gives it the whole answer of each node it names.
- **`inputs`** gives it only what you pick of a node, in place of that: `["look.files"]`. A node in `after` that no path names still gives its whole answer. It may reach further back than `after`.
- **`order_only`** hides the answer of a node it waits for. The node stands in both: `"after": ["build", "look"], "order_only": ["build"]`. You seldom need it.
- **`schema`** is what the answer must look like. weef asks for it, checks it, and lets the agent correct itself once. So leave the format out of the goal. Without a schema, plain text comes back as `{"result": "<text>"}`.
- **`{run.KEY}`** in a goal, context, question, `profile`, fan-out goal or the `store`, `id` or `actor` of `bead_close` is filled in at the start of the run, from `run_context`. A saved graph also fills an `options` entry, a `default_option`, an `echo` output and an `until_argv` element, in its own steps and in the saved steps of a graph file that includes it; in a graph file's own steps these stay as they are written, with a warning that names them, and an `until_argv` is refused. Everywhere else, as in a `when`, an `effects` path or a schema, it is neither filled in nor refused.

## One node, many agents

`fanout` runs one agent for each of `items`, or of `items_from`, a list in an earlier answer. `{item}` is the item and `{index}` its number. When an item is an object, `{file}` is its field `file`. A list that is empty fails the whole run (`fanout_empty`), also with `"on_fail": "skip"`; a `when` in front avoids it.

**From three items on, a fan-out does not wait for all of them.** It is done once more than half have answered, and starts no more then. Say `"quorum_mode": "all"` when every item counts. `"quorum": 2` is a race: the first two answers count, and the agents still at work are ended. `all` is `done` when more than half have answered and `failed` otherwise: read `failed_items`, a number, to tell. When one answer is enough and the others should still finish, say `"quorum": 1, "quorum_drain_s": 86400`.

Later nodes read `<id>.items`, the answers of the items that succeeded, or `<id>.all_results`, one row per item with its `status`.

```json
{
  "name": "summaries",
  "nodes": [
    {"id": "read", "type": "agent", "shape": "recon",
     "fanout": {"items": [{"file": "a.md"}, {"file": "b.md"}, {"file": "c.md"}], "goal": "Summarise {file} in two lines.", "quorum_mode": "all"}},
    {"id": "page", "type": "agent", "after": ["read"], "inputs": ["read.items"], "goal": "Write one page out of the summaries."}
  ]
}
```

## Nodes without an agent

```json
{
  "name": "wait-and-merge",
  "result": "both",
  "nodes": [
    {"id": "limits", "type": "echo", "output": {"max": 3}},
    {"id": "built", "type": "gate", "wait": {"until_argv": ["test", "-f", "/tmp/build.done"], "every_s": 30, "timeout_s": 1800}},
    {"id": "ok", "type": "gate", "question": "Ship it?", "options": ["yes", "no"], "after": ["built"]},
    {"id": "both", "type": "join", "after": ["limits", "ok"], "keys": {"max": "limits.max", "said": "ok.answer"}}
  ]
}
```

- **A gate with a `question`** asks a person, as soon as it is ready and also while other nodes work. It holds only what comes after it. Later nodes read `ok.answer`. It waits as long as it takes. Earlier answers in it are not filled in: a `{look.names}` stands in the question as it is.
- **A question that answers itself** has `"hold_timeout": 3600, "default_option": "no"`: after so many seconds it takes that option. Both are needed: a `hold_timeout` alone keeps the question open for ever. Use the two only when the task says what silence means. Each agent behind such a gate then needs a `timeout` at least as long, here `"timeout": 3600`, or the graph is refused.
- **A gate with a `wait`** waits for a time (`{"wait_s": 60}`) or runs a command until it succeeds. The command has no shell, nothing is filled in, and its program must be an installed one. It runs in the run folder, so it can look at a file that an earlier agent left under `work/<id>`.
- **A `join`** puts values together, and an **`echo`** is a constant.
- **An `exec`** runs one fixed command. Not every adapter allows it.

## Branches

`when` decides whether an agent or a gate runs: `"when": "out.go.answer == 'yes'"`.

- It reads `out.<node>.<field>`, with `==`, `!=`, `<`, `<=`, `>`, `>=`, `and`, `or`, `not` and brackets. The node must be somewhere before this one.
- **Node ids in a `when` have no hyphens.** `out.my-step.x` cannot be read, and brackets or quotes do not help. Write every id with `_`, also when the task spells it with a hyphen: `my_step`.
- A field that is not there is `None`. A comparison that makes no sense, such as text with a number, is an error: the agent then runs, and a gate stays closed.
- What hangs only on a skipped node is skipped too. A node with another parent that is done still runs. `"on_skip": "pass"` lets everything behind the skipped node run; the skipped node itself then shows `done`, and those behind it are given `{"agent": "skipped"}` for it.
- **Say `"skip_ok": true` with every `when`** that may be false on purpose. Without it, or an `alternate_validation`, the run fails at its end if a node behind the skipped one was done.
- **A step with two or more followers that are all skipped fails the run**, also when each has `skip_ok` or an `alternate_validation` (`dead_end`). One follower is fine.

## When something fails

weef tries an agent again by itself when its provider was down, or when it ran out of time after it had used a tool. After that its node has failed. Nodes beside it go on, those behind it do not start, and the run ends `failed`. A step whose agent reports in words that its work failed is `done`. It fails, `declared_failure`, when `{"node_outcome": "failure"}` stands anywhere in its last reply, also as a quotation, with no `success` after it. A step with `"shape": "build"` is asked to end with that line when its work did not land, and any step may.

`on_fail` changes that:

- `"on_fail": "skip"` goes on without the node. What hangs only on it is skipped.
- `"on_fail": "abort"` starts nothing more once nothing else is running: the lane beside it goes on starting steps until then, and the run ends `failed`.
- `"on_fail": "<node>"` goes on with that agent. It is a node like any other and would also run after a success, so give it a `when`, and let later nodes wait for both:

```json
{
  "name": "with-a-fallback",
  "nodes": [
    {"id": "fast", "type": "agent", "goal": "Find the owner of the service in the wiki.", "on_fail": "slow"},
    {"id": "slow", "type": "agent", "after": ["fast"], "when": "not out.fast", "skip_ok": true, "goal": "Find the owner of the service in the git history."},
    {"id": "write", "type": "agent", "after": ["fast", "slow"], "goal": "Write to the owner you were given."}
  ]
}
```

`on_fail` takes effect once nothing else is running. A `join` behind such a node waits for that, and leaves its keys out.

An agent that died after it had answered leaves a `partial` answer. A node behind it starts only with `"after_partial": true`, or when it lists that node in `order_only`, or when the answer declared nothing left (see `## Remaining` and `status` in `references/keys.md`). A `join` takes both keys too: `order_only` releases it onto a partial parent and its explicit `keys` still read that parent. `"harvest_policy": "validate"` on the node makes a full answer that an agent left at its time limit count as `done`.

`"on_exit": "<agent>"` on the graph names an agent that runs last, however the run ended, and is told how. Not after the graph's `budget` ran out: there it stays `pending`. A changed `retry` counts as changed work, so `amend` starts the step anew; an amended `timeout` does not reach an agent that is at work.

## Limits

- **`shape`** sets the time and the turns of an agent: `recon` and `review` have 40 minutes, `build` and `publish` 25. Without one it is `build`. `timeout` (seconds) and `max_turns` override it. `shape` cannot stand beside `mode: single_call`. `timeout` is also the longest wait for a free seat: an agent that waited that long fails `seat_wait` and is never asked.
- **`budget: {"tokens": N}`** on the graph stops a run that costs too much. It is asked before each new agent, and the run then ends `partial`. A step that has not run yet is weighed with the mean of all attempts of the run so far, so a small `budget` on a step can keep it from starting at all.
- **`concurrency`** is how many agents of the run work at once, the items of a fan-out included. It is 4 when you leave it out. Ask for more when many steps or items can go side by side: you get up to what the machine allows, and a warning when that is less.

## Before you run it

1. Does every goal make sense to someone who has read nothing else?
2. Does each node that needs an answer have the node that gives it in `after`?
3. Does a fan-out where every item counts have `"quorum_mode": "all"`?
4. Does each `when` have a `skip_ok`, and ids without hyphens?
5. Does each agent behind a `hold_timeout` have a `timeout` as long?
6. Does a thing that cannot be undone stand behind a gate with a question?
7. Does `result` name the node whose answer you want back from `weef wait` or `weef status`? It cannot be a gate. Leave it out when no single node has the answer.
