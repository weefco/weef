# @weefco/weef-pi-durable

This is the example of an agent that is a library, not a program, behind `weef`. Pi Durable is a TypeScript library;
`src/program.ts` is the small program that turns one prompt into one Pi Durable conversation and prints its turns as JSON
lines on stdout, and `src/index.ts` is the host adapter that starts it and reads those lines. For a plain adapter, built
around a harness that is already a program, see `adapters/pi` (one file).

## Install

```sh
bun add -g @weefco/weef @weefco/weef-pi-durable
weef run graph.json --on pi-durable --model <provider>/<model>
```

## Models and keys

A step names its model as `<provider>/<model>`, or `--model <provider>/<model>` starts a run with it. The provider is any
provider of pi-ai, with its own key in the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …), or `openai-compatible`
for an endpoint of your own. `openai-compatible` reads `WEEF_PI_BASE_URL`, `WEEF_PI_API_KEY_ENV`, `WEEF_PI_MODELS` and,
optionally, `WEEF_PI_CONTEXT_WINDOW`, `WEEF_PI_MAX_TOKENS` and `WEEF_PI_REASONING`. There is no default model: a step
without one ends at once as a model error that is not tried again, with a line that says how to name one. A provider or model that is not there
is a model error with 404; a key that is missing or wrong is a login failure that names the variable to set.

No command of an agent sees a provider key: the shell of the `bash` tool gets an environment without it (including AWS
session and secret keys). A value that a provider repeats in an error is cut before the error is printed or stored.

## Conversations

Each session has one SQLite store in `pi/` beside the rounds of its run, under the run folder, so it goes when the run
goes. The adapter finds that folder from the prompt file. Every reply is printed as soon as the store has it, with the
session's usage by then, so a host round killed inside a tool goes on in the same conversation. After a round is killed
in the middle of a tool, the next round opens the store with that tool marked interrupted and Pi finishes the prompt
that was under way with one model call before the new prompt, without running the tool again.

## Version

Pi Durable calls itself experimental, so this package pins `@earendil-works/pi-durable`, `@earendil-works/pi-ai` and
`@earendil-works/chord` at exactly `1.12.0` in its own `package.json`. A new release is a pull request that raises all
three together: raise them, run `bun install --ignore-scripts`, run the two test files with
`bun test --timeout 300000 ./adapters/pi-durable/test/adapter.test.ts ./adapters/pi-durable/test/program.test.ts`, then
run the proof with your own login:

```sh
bun run proof -- --on pi-durable --model <provider>/<model>
```
