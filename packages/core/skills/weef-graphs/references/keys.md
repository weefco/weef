# Every key of a weef graph

weef refuses a key it does not know. Times are in seconds. A path such as `look.files` is a node id, then the fields of its answer. A node id may hold dots: the node of a path is the longest id it starts with, and a path whose start fits two nodes is refused.

## The graph

| Key | What it does |
|---|---|
| `nodes` | the nodes. The only key a graph must have |
| `name`, `description` | what people see. A run without a name is called `workflow` |
| `result` | the node whose answer is that of the run. No gate |
| `on_exit` | an agent that runs once, last, whatever the run came to, except after the graph's `budget` ran out, where it stays `pending`. It is told the status of the run and what failed. Nothing may depend on it |
| `defaults` | values for every agent that does not set them: `context` (put before its own), `schema`, `model`, `provider`, `reasoning`, `timeout`, `max_turns`, `retry`, `require_route`, and `after_partial`, which holds for gates and joins too |
| `concurrency` | agents at work at once, fan-out items included. 4 when left out. You get no more than the machine allows, and a warning when that is less than you ask for |
| `item_concurrency` | items of one fan-out at work at once. When left out, as many as `concurrency` lets through. Set it to hold one fan-out back; it cannot give more than `concurrency` |
| `budget` | `{"tokens": N}`: the number of `tokens` for the whole run, cached and written tokens included. Asked before each new agent. The run then ends `partial` |
| `run_context` | `{"required": ["KEY"], "defaults": {"KEY": "value"}}`: what `{run.KEY}` stands for, and what a launch must give. Without it, a `{run.KEY}` nobody filled in stays in the text as it is |
| `params` | the strict form of `run_context`. Each entry has `kind` (`pin` or `tune`) and may have `desc`; a `pin` has neither `domain` nor `default`, a `tune` needs `domain` and may have `default`. See below |
| `model_policy` | `require_model`: `true` refuses an agent without a model. `forbidden_models`: a list of models that are refused |
| `wake_tier` | `full`, `quiet` or `silent`: the default for its nodes. See below |
| `requires_plugin` | the lowest hermes-workflows release the graph was written for. Checked as a version string, and nothing more: weef judges the graph by the keys it uses, and refuses what it does not serve by name |
| `grammar` | `wf/1`, the only one there is |
| `provenance` | notes on where the graph comes from: `owner`, `version`, `source`, `saved_at`, `source_digest` |
| `retry` (`mode`, `resume_floor_s`), `max_seats` | checked, and without effect in weef |
| `include` | puts saved graphs into this one. Only where the adapter does it |

## Every node

| Key | What it does |
|---|---|
| `id` | letters, digits, `_`, `-` and `.`, at most 64. No `-` when a `when` reads it. `x.1` is taken when `x` is a fan-out or a consolidate step |
| `type` | `agent`, `gate`, `join`, `echo` or `exec` |
| `after` | the nodes it waits for |

## Agents and gates

| Key | What it does |
|---|---|
| `when` | runs it only if this is true |
| `on_skip` | `prune` (default) skips what hangs only on it, `pass` lets that run; with `pass` the skipped step shows `done`, and those behind it are given `{"agent": "skipped"}` for it |
| `skip_ok` | `true`: it is fine that `when` skips it. A step with two or more followers that are all skipped fails the run, `dead_end`, also when each has `skip_ok` |
| `alternate_validation` | in place of `skip_ok`: the node that did the work instead. It must be done |
| `after_partial` | `true`: start also behind a node that left only a partial answer |
| `order_only` | nodes that it waits for and does not read. Each must stand in `after` too |
| `requires` | `{"look": ["files"]}`: fails at once, before it starts, when that is not in the answer |
| `suite_proof` | `true`: when it is done, nodes behind it may publish |
| `wake_tier` | what the owner of the run is told. `silent` keeps its question or its failure quiet. The end of a run is always told |
| `where`, `by` | only with `params`. See below. An `echo` takes them too |

A `join` takes `after_partial` and `order_only` too; see `## Joins and echoes`.

## Agents

| Key | What it does |
|---|---|
| `goal` | what to do. Every agent needs one, or one in its `fanout` |
| `context` | background. The agent reads it after the goal |
| `inputs` | paths into earlier answers. A node in `after` that one of them names gives only that, and any other its whole answer |
| `schema` | what the answer must look like. See below |
| `shape` | time and turns: `recon` 2400 s and 100, `review` 2400 s and 65, `build` 1500 s and 65, `publish` 1500 s and 75. Without one: `build`. Cannot stand beside `mode: single_call` |
| `timeout`, `max_turns` | override the shape. At most 86400 and 200. `timeout` is also the longest wait for a free seat: an agent that waited that long fails `seat_wait` and is never asked. At `max_turns` the agent is told in the same session that it has as many turns again, and to finish with what it has, with its whole task behind that. That happens as often as `retry.bounded` says. Then its node fails, `cap_exhausted`, or is `partial` if it had answered |
| `max_api_calls`, `max_input_tokens` | end the agent when it has used so much. What is read from a cache does not count, what is written to it does. Its node fails, `ceiling_exceeded` |
| `budget` | `{"tokens": N}` for this node alone. A step that has not run yet is weighed with the mean of all attempts of the run so far, so a small budget can keep it from starting: it ends `budget_exhausted` with 0 spent. For a fan-out: starts no more items once they have used so many |
| `model`, `provider` | who answers. Leave them out for the default. `provider` needs a `model`. A model is named `<provider>/<model>`; a short name (a tier or an alias) comes from the file that `WEEF_MODEL_TABLE` names, and an unknown name is refused with the tiers and aliases that file holds |
| `require_route` | checked and handed on. Core does not act on it |
| `reasoning` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or `ultra` |
| `retry` | `{"transient": 2, "bounded": 1}` are the defaults, 8 the most. `transient`: the model never answered. `bounded`: it died after it had done work. A login that is at its limit, or a Hermes gateway that restarts or has crashed, is waited for after these, within `timeout` and without a number of tries, unless `transient` is 0; `status` has `retryAtMs` and `retryWhy` meanwhile. The step holds no seat then, but keeps its place in the run's `concurrency` |
| `on_fail` | `skip`, `abort`, or the id of an agent to go on with. `abort` starts nothing more once nothing else is running |
| `harvest_policy` | `validate`: a whole answer counts as done though the agent died after it. `strict` (default): it is `partial` |
| `fanout` | one agent per item. See below |
| `consolidate` | `{"from": "<fan-out>", "batch": 1}`: `from` names the fan-out, `batch` says how many items at a time; runs this agent on the items as they finish. One such node per fan-out. Leave the fan-out out of `inputs`: the batches get its items anyway. When the fan-out is served, the tally is made before `on_fail` and effect checks: it is `done` when every answer was taken in, `partial` when a batch died with some, `failed` when none was; an item without an answer is only named in `missing` |
| `effects` | files it must leave, or its node fails: `[{"file": "work/<id>/report.md", "min_bytes": 100}]`. `file` is the path from the run folder, and an agent works in `work/<id>`; `min_bytes` is its least size, and `sha256` asks for that very content. At most 8 rows. An effect elsewhere names `target` and `expected-readback`. A `{run.KEY}` here is neither filled in nor refused |
| `publishes` | `true`: refuses to run unless a node with `suite_proof` before it is done |
| `tier`, `resume_hint` | notes. Without effect in weef |

**Keys of a harness.** The host serves `read_only` (reads and searches, nothing else), `mode` (`single_call`: one answer, no tools, at most 300 s unless you say otherwise) and `display_title` (at most 100 characters); a harness that cannot keep one refuses the step at launch, in a line that says why. `profile`, `repo` (fails when it leaves changes that are not committed) and `bead_close` (`store`, `id`, `actor`) work only with an adapter whose door serves them: the adapters in this repository serve none of the three.

**Refused at launch, whatever the adapter:** `toolsets`, `fallback_models` and `rework` (`to`, `max_iters`).

### `fanout`

| Key | What it does |
|---|---|
| `items` | the list. An item is a text or an object, and may have a `goal` of its own |
| `items_from` | the list in an earlier answer. That node must be in `after`. An empty list fails the whole run (`fanout_empty`), also with `on_fail: skip` |
| `goal` | the goal of each item: `{item}`, `{index}`, and `{field}` for a field of an object |
| `schema` | what each answer must look like |
| `quorum` | done after so many answers, and the items still at work are ended at once, unless `quorum_drain_s` gives them time. Without it: done after more than half, from three items on, and those at work finish. One or two items are all waited for |
| `quorum_mode` | `all`: waits for every item. It is `done` when more than half have answered, so read `failed_items`, a number. With fewer it is `failed`, and the steps behind it do not start |
| `quorum_drain_s` | how many seconds the other items have from then on. Those at work go on, the rest still start, and the fan-out is over with its last item. What is not over in time is ended. `"quorum": 1, "quorum_drain_s": 86400` is `done` when one has answered, and waits for all of them, up to a day after the first answer |
| `ledger` | one row per item that names its source: `"look.files"`, or `{"source": "look.files", "artifact": {"file": "...", "sha256": "..."}}`. A run does not start when such a file is missing or another one. `file` is a path in the run folder, which `weef run` makes itself and empty, so leave `artifact` out there |

Its answer is `{"all_results": [{"item", "status", "output"}], "failed_items", "cancelled_items"}`, and `<id>.items` is the list of the outputs that are done.

### `schema`

`type`, `required`, `properties`, `items`, `enum`, `minItems`, `maxItems`, `minLength` and `description`. Types are `object`, `array`, `string`, `number`, `integer` and `boolean`. `enum` needs a type of string, integer or boolean. Any other limit goes into a `description`, which the agent reads.

## Gates

| Key | What it does |
|---|---|
| `question`, `context` | what a person is asked, and what he should know |
| `options` | the answers there are. An answer may go on after a colon: `yes: but not the docs`. Without options any text will do |
| `hold_timeout`, `default_option` | after so long, take that option. Both are needed: a `hold_timeout` without a `default_option` keeps the question open for ever. When agents are behind the gate, give each a `timeout` at least as long. A graph where no agent has one is refused, and a shorter one is warned of |
| `wait` | in place of a question. `wait_s`: a time, at most 86400. `until_argv`: a command that is run until it exits 0, `every_s` (60 by default, at most 3600) apart, for `timeout_s` (3600 by default, at most 86400) at most, and `check_timeout_s` (at most 86400) for one try. Without `check_timeout_s` one try may take `every_s`, and 300 s at most. A try that takes longer is cut off and counts as one that failed. When that was so at the end, the failure of the gate says it. With `wait_s` and `until_argv`, the first try comes after `wait_s`. `timeout_s` must be greater than `wait_s`, so a check whose `wait_s` is 3600 or more needs its own `timeout_s` |

What later nodes read: `answer`. With `options` also `answer_detail`, the part after the colon, and `answer_raw`. `_machine` when no person answered. For a wait also `waited_s`, and for a command `last_exit`, `stdout_tail`, `stderr_tail` and `attempt`. A `when` that reads anything else is refused.

The program of `until_argv` is a full path, or a name on `PATH`, below `/usr`, `/bin`, `/sbin`, `/opt`, `~/.local/bin` or a folder that the adapter adds. A program is refused when a folder on its path is named `.worktrees`, `worktrees`, `grafts`, `lanes`, `scratch`, `tmp`, `cache` or `workflows`, because a tree that holds such a folder may move. `WEEF_ARGV_STABLE_ROOTS` sets the folders after `/opt`: a path-separated list of absolute paths. It replaces `~/.local/bin` and the folders of the adapter, so name those too when you still need them. There is no shell; a `{run.KEY}` is filled in only for a saved graph.

## Joins and echoes

| Key | What it does |
|---|---|
| `keys` | for a join: `{"label": "node.field"}`. A path that is not in the answer fails the join |
| `wait` | for a join: `terminal` (default) waits for all, and fails when one failed and no `on_fail` caught it. `any` starts it as soon as one is done, or left a partial answer that this join takes. It reads every answer that is there by then, and leaves out the keys of the others |
| `after_partial` | for a join, as for an agent: `true` starts it behind a node that left only a partial answer |
| `order_only` | for a join, as for an agent: nodes it waits for that do not hold it back; each must stand in `after` too. It does not hide them from `keys`: a join still reads its explicit key into a parent named here |
| `output` | for an echo: any JSON value, as it is |

An echo may also have `publishes`, `effects` and `bead_close`.

## `exec`

`exec` runs one fixed command, with no model and no session. Only where the adapter runs commands, and it may ask a person first.

| Key | What it does |
|---|---|
| `argv` | the program and each argument. No shell, nothing filled in or expanded. The program is found as for `until_argv` |
| `cwd` | a folder below the run folder |
| `timeout` | 60, at most 300 |
| `stdin` | its input, at most 65536 characters |
| `env` | names of variables it may see, at most 16 |
| `expect_exit` | the exit codes that are fine. `[0]` |
| `parse` | `text` (default) or `json`, so that later nodes can read its fields. `json` reads the whole output, up to 1048576 bytes; more than that fails the step |
| `read_file` | takes a file it wrote in place of what it printed |

A command that was cut off by a crash runs again from its start. Write one that may run twice.

## `params`

The values a graph takes, checked at the start of the run. Every `{run.KEY}` must be declared, and everything declared must be used. A graph has `params` or `run_context`, not both.

```json
{
  "name": "study",
  "params": {
    "TOPIC": {"kind": "pin", "desc": "what to study"},
    "DEPTH": {"kind": "tune", "domain": ["quick", "deep"], "default": "quick"}
  },
  "nodes": [
    {"id": "read", "type": "agent", "goal": "Study {run.TOPIC}, {run.DEPTH}.", "by": {"DEPTH": {"deep": {"shape": "recon"}}}},
    {"id": "check", "type": "agent", "after": ["read"], "goal": "Check the claims.", "where": {"param": "DEPTH", "in": ["deep"]}}
  ]
}
```

A `pin` must be given. A `tune` is one of its `domain`. `where` (`param`, `in`) keeps a node, and all behind it, only for those values. `by` changes keys of a node for a value.

## Partial answers and Remaining

An agent that died after it answered leaves a `partial` answer, and the steps behind it do not start until it is settled; they start over it only with `after_partial: true` on them or when they list that step in `order_only`. A `join` takes both keys too: `order_only` releases it onto a partial parent and its explicit `keys` still read that parent. What the partial declared is read from two places:

- the `status` key of its answer: `done`, `ok`, `success` or `pass`, in any case, does not block; any other value does;
- a `## Remaining` heading in its reply or in the `answer.json` it left: at any `#` depth, the word `Remaining` in any case, and the `-` or `*` bullets under it until the next heading or code fence. An empty bullet is dropped, and no heading is an empty list.

A partial with an empty list and a status that does not block is released to the steps behind it, without `after_partial`, when the step's `shape` is `recon` or `review`, it has no `repo` and no `publishes: true`, and it left nothing running. `harvest_policy: validate` makes a partial `done` when the step declares a `schema`, the list is empty and the status does not block.

## Why a node failed

`error_class` in its record is one of: `answer`, `schema`, `answer_schema_invalid`, `timeout`, `cap_exhausted`, `ceiling_exceeded`, `crashed`, `transport_exhausted`, `malformed_turn`, `transport`, `quota_exhausted`, `provider_400`, `unresolved_model`, `unknown`, `precondition`, `inputs`, `fanout_empty`, `effect_receipt`, `budget_exhausted`, `incomplete_work`, `bead_close`, `cancelled`, `killed`, `declared_failure`, `seat_wait`, `spawn`, `left_live_descendants`, `quorum`, `ratelimit`, `resume_policy`, `not_logged_in`. Read `error` beside it first.

`transport` is a provider or connection that failed, `schema` and `answer` are not the answer that was asked for, `cap_exhausted` is turns, `inputs` is a path that is not there, `precondition` is `requires`, a join or `publishes`, `declared_failure` is `{"node_outcome": "failure"}` in its last reply, and `not_logged_in` is a harness that nobody is logged in to, which fails the step after one try. `left_live_descendants`, `quorum`, `ratelimit` and `resume_policy` are read from a record and never minted by the engine; `unknown` is the open tail of a failure that fits no other class.
