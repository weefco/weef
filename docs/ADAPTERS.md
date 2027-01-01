# Writing an adapter for a program

The host is the package `@weefco/weef`. It runs graphs on any harness that is a program: it takes a prompt on stdin, prints what it does, and ends. An adapter is one file that says how that program is started and what its output means. The host does the rest.

Read `packages/host/src/adapter.ts` first. It has every member with its contract, and this page has what the types cannot say. `packages/host/test/support/standin-adapter.ts` is as small as an adapter gets. The two to read are `adapters/pi/src/index.ts` (an ordinary harness, one file) and `adapters/pi-durable`, with its `src/program.ts` (a harness that is a library). A harness that is no program needs an adapter on core instead: `packages/core/README.md`.

A **round** is one prompt and the process that works on it. An agent has one round, and more when it is corrected or asked again.

## How weef finds an adapter

- **A package under `@weefco`**, weef's own scope, that has `@weefco/weef` in its `peerDependencies` is found by itself where weef is installed: `bun add -g @weefco/weef-codex`, then `--on codex`. The name after `--on` is the `name` of the adapter.
- **Any other** is added once, by its file or the name of its package: `weef harnesses --add <module>`. What stands there goes before an installed one of the same name.

In `config.json`, `args` under a harness goes to every command line of it, and `paceS` starts agents that many seconds apart, whatever run they are of, for a harness whose agents contend on one lock.

`program` says what your command line starts and how to get it. `weef run` refuses with that line on a machine that has no such program, and `weef validate` warns. For a harness without a login, give `notLoggedIn(<what to do>, <what the harness said>)` as the `end`: the step fails at once and the reader knows what to type.

## What `hear` is given

- **All of stdout so far, as one string, again and again.** While a round runs that is up to twice a second, and once more when it is over. Keep nothing between two calls.
- **Without the lines that you name in `skips`.** The host holds the rest for as long as its driver lives, and a string holds only so much in any runtime of this kind — a few hundred million characters. So name what `hear` makes nothing of, such as partial messages: of what Pi prints that is more than three quarters. Name only what you know, because a line that is skipped by mistake is never heard.
- Only this round's output. The host puts the rounds of an agent together, and adds the prompts: report no `user` turns.
- `end: "complete"` once the harness itself is through, and not at an error that it tries again by itself. The round is over only when the process is: a program that says `complete` and does not exit runs into its time limit.

## Turns

One reply of the model is one `assistant` turn, with its text and its tool calls, in however many events it comes. Each result of a tool is one `tool` turn.

When a harness does not say where a reply ends, a tool that starts after another one has ended begins a new reply.

| weef takes | From |
|---|---|
| `max_turns` | the number of `assistant` turns in this round that say `answered: true`. A reply that failed is none, because the harness may ask again by itself; what it used still counts for `budget`, and the time limit ends an agent whose provider never comes back. Every agent has a limit. With `keepsMaxTurns: false` the host looks twice a second and ends the program when there is one more than the limit, so a quick agent gets a few more. With `true` your program stops by itself, and you report a `turn-limit` |
| whether the provider has answered | an `assistant` turn with `answered: true`. Report a reply that ended in an error with `false`, or leave it out: one that counts as answered uses up the free retries |
| whether the agent has done work | a `toolCall` part in an `assistant` turn |
| `max_input_tokens` | the sum of `inputTokens` since the last prompt: new input, where what is read from a cache does not count and what is written to it does |
| what the step has used, and `budget` | the sum of `tokens` over all rounds: everything, caches and output too |

A harness that counts for the whole session reports `total` and leaves the turns at 0. The host takes off what earlier rounds used and puts the rest on the last reply. Without a reply in the round it is lost.

## When to report `session`

As soon as you know it: `weef steer` reaches an agent at work by it. Many harnesses print an id in their first line and cannot resume it before the model has replied, so the host goes on in the session of the last round that has an `assistant` turn. Without one the next round starts a new conversation with the whole task, and only the work of the lost round is gone.

A round that is `complete` has to have a session, because a correction does not repeat the task.

## What becomes of each end

`end` goes before the exit code. Without an `end`, the exit code decides. A **free retry** is one of `retry.transient` of the step (2 if it says nothing), and a **paid retry** one of `retry.bounded` (1).

| `end`, or the exit code without one | Error class | No reply yet | After a tool call | After words only |
|---|---|---|---|---|
| `complete`, or exit 0 | none | read as the answer. If that is not valid, one correction | the same | the same |
| `model-error`, `cause` 408, 409, 425, 429, 500, 502, 503, 504, 529 or `connection` | `transport` | free retry | paid retry | fails |
| `model-error`, any other status, such as 403 | `unknown` | free retry | fails | fails |
| `model-error`, `cause` 400 | `provider_400` | fails | fails | fails |
| `model-error`, `cause` 404 | `unresolved_model` | fails | fails | fails |
| `model-error`, `cause` `quota` | `quota_exhausted` | fails | fails | fails |
| `model-error`, `cause` `login` | `not_logged_in` | fails | fails | fails |
| `model-error`, `cause` `limit` | `unknown` | free retry, then waits for the end of the limit | fails | fails |
| `turn-limit` | `cap_exhausted` | fails | paid retry | fails |
| exit 1 to 128 | by its words, else `unknown` | free retry | fails | fails |
| `interrupted`, exit above 128, or a process that is gone | `crashed` | asked again at once | the same | the same |

- A round that is `crashed` is asked again up to 3 times, while its time limit lasts.
- `limit` is for a harness that says itself that it can ask nothing now, because its login is at a limit or its own server restarts, and not for a provider's 429. Where the step would fail, it waits until `untilMs`, or about five minutes when that is missing or has passed, and is asked again, as often as its `timeout` leaves room for. It fails at once when the next wait would outlast that, and with `retry.transient: 0` it never waits.
- When no try is left, a valid answer in what the agent said, or in the `answer.json` it wrote in its work dir, makes the step `partial` instead of `failed`.
- A harness that fails with exit 0 needs an `end`, or its error is read as an answer.

**Words change the class.** Core reads a status and the first line of `detail` as one line, and these words in it go before the status:

| Words | Class |
|---|---|
| `model not found`, `no such model`, `unknown model`, `model does not exist` | `unresolved_model` |
| `not supported` | `provider_400` |
| with 429 only: `usage limit`, `quota exceeded`, `subscription`, or a reset in minutes, hours or days. Also `limit reached` or `billing`, unless the text says `rate limit` or names a wait in seconds | `quota_exhausted` |

So a 429 that says "Rate limit reached" passes and is asked again, and one that says "5-hour limit reached" is not. Without a `cause`, or for an exit code, only a line with `error code: <status>` or one that begins with `Connection error.` or `Request timed out.` counts, and the last such line decides: `503 overloaded` alone is `unknown`. The whole list is `classified` in `packages/core/src/engine/children.ts`.

## What is sent again

| After | The agent gets | In |
|---|---|---|
| an answer that is not valid | only what was wrong with it, once | the same session |
| a retry of a round that had done nothing, when the prompt before it carried no note | the whole task, `rules` too | the last session you reported, or a new one |
| any retry of a round that had replied, and any retry after a note that no round has answered yet | a note naming the kind of the end and its code, the time it has when the prompt goes out (none while a quorum window of its step is open), and that it is to go on; in a new session its folder and how many files are there; the whole task, `rules` too, always follows the note | the last session you reported, or a new one |
| the driver of the run died | nothing: the program works on, and the next driver finds it | the same process |
| the owner says `weef retry` | the whole task | a new session |

## A text in front of the prompt

A harness may take the first word of a prompt for a command of its own, and answer it itself: Claude Code does this with `/status`, `/clear` and `/compact`, and no model sees the goal. `start` gives such a text as `before` of the `Program`, and the host writes it in front of the prompt on stdin. It has to end in a space or a line break, or the word that follows it is no word of the prompt. `prompt.json` and what core sees of the conversation hold the prompt alone; `prompt.txt`, from which the program reads its stdin, holds the text and the prompt. `test/laws.ts` holds every adapter to it.

## How an agent is ended

At a limit, a `stop` or a `kill`, the process tree of the program is ended across process groups: every process that descends from it is stopped first, then its group is killed. There is no SIGTERM before it, so nothing can be cleaned up or printed. When a program ends by itself, what it left in the background lives on as well.

## What an agent leaves in its harness

A harness that keeps the background commands of its sessions outside the programs of their agents can end them for weef, with `Talk.endLeft(sessions)`. One call has every session that is to be ended by then, those of all homes and profiles, the most urgent first. It answers for each session what it could not end, or nothing. What was started in a session after its `beforeMs` is of somebody who went on in it, and stays. Where the turn of an agent can go on without its program, the same holds for turns: one that began before is ended too, or it starts more.

The host gives the call ten seconds. A step whose session could not be ended, or that it got no answer for, is named with the reason under `atWork`. Such a session comes again when its run ends, and with each `weef tick` for a day from the first time that it could not be ended.

## What a step asks for

- **`readOnly` and `singleCall` are promises.** The harness has to keep the tools away, those of the owner's MCP servers too. Asking the agent in words is not enough. On Codex a `read_only` step runs with `--ignore-user-config`, so it ignores `~/.codex/config.toml` entirely: keep credentials in the environment.
- **What you cannot keep, refuse.** `refuse` is for what the harness can never do. `judge` is for what only this machine can tell, such as a sandbox that does not start here. Both are asked before anything of a run starts, and `weef validate` asks them too. A step that ran without its limits looks `done`.
- **The owner wins over the step.** The adapters that ship put `args` after what the step asks for. Where the harness takes the last of two flags, an owner's `--tools` lifts `read_only`, and no law sees that.

## The work around the file

1. `adapters/<name>/` with `package.json` (copy the one of `adapters/codex`), `src/index.ts` and `test/adapter.test.ts`.
2. Add the folder to `workspaces` in the root `package.json`, then run `bun install --ignore-scripts` and commit the lock file.
3. Name the adapter in `README.md`, in `docs/ARCH.md` section 10, and under "Layers" in `CONTRIBUTING.md`.
4. Record real output. In an empty folder, run the command line that your `start` gives, with a prompt on stdin, and keep what it printed in `test/recorded/`. Take a tool call, a second prompt in the same session, a model that does not exist, and the turn limit if the harness keeps one. weef keeps the same for each round of a real run, in `$WEEF_HOME/runs/<run>/rounds/<round>/` as `stdout`, `stderr` and `exit`. The fields and flags an adapter reads are those of the versions named in the root `README.md`.
   Before a recording is committed, take out account and organisation ids, how much of a plan was used, home folders, host names and addresses of servers, and ports.
5. Give the recordings to `adapterLaws` from `@weefco/weef/laws`, as `adapters/codex/test/adapter.test.ts` does, with the command line of your harness for each thing that a step can ask, or `"refused"`. Count the replies and tokens in the file by hand, and take the command lines from the help of the harness, not from your adapter. The laws cannot see a failed reply that says `answered`, or a `read_only` that does not hold. Try those.

```sh
bun test --timeout 300000 adapters/<name>/test/adapter.test.ts
bun run check && bun run lint
```

Then try it with a home of its own. An agent of weef has `WEEF_RUN` and `WEEF_SEAT` set, and with them `weef run` is refused as `too_deep`:

```sh
unset WEEF_RUN WEEF_SEAT; export WEEF_HOME=$(mktemp -d)
./packages/host/src/cli.ts harnesses --add adapters/<name>/src/index.ts
./packages/host/src/cli.ts run graph.json --on <name>    # prints the id of the run
./packages/host/src/cli.ts wait <run>
```

Try a tool call, an answer that misses its `schema`, `max_turns: 1`, `read_only`, and a `stop` in the middle of a command. Kill the program in its first second, and later in its work: both times the step has to end `done`. Kill the driver (`cli.ts drive --run <run>`), and `wait` goes on with the same process.
