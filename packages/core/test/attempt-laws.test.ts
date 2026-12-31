import assert from "node:assert/strict";
import test from "node:test";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { next, openLaunch, want, type ChildDeath, type Host, type Round, type Run, type Turn } from "../src/index.ts";
import { resumed } from "../src/run.ts";

import { NO_FILES } from "./support/simulate.ts";
const host = (nowMs: number): Host => ({ nowMs, draw: () => 0, files: NO_FILES });
const SEAT = { provider: "p", modelId: "m" };
const ANSWER = "```json\n{\"n\": 1}\n```";

function opened(
  nodes: readonly JsonObject[],
  { nowMs = 0, restartLimit = 0 }: { readonly nowMs?: number; readonly restartLimit?: number } = {},
): Run {
  const launch = runLaunch({ graph: { name: "attempts", nodes: [...nodes] } },
    { model: SEAT, restartLimit, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } });
  return openLaunch(launch, "/run", host(nowMs));
}

const user = (text: string): Turn => ({ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 });
const call = (inputTokens = 10): Turn => ({ role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens });
const says = (text: string): Turn => ({ role: "assistant", parts: [{ kind: "text", text }], answered: true, inputTokens: 10 });
const asked = (run: Run): readonly string[] => want(run).prompts.map(({ id }) => id);
const row = (run: Run, id: string): JsonObject =>
  (want(run).records as unknown as Record<string, JsonObject>)[id] ?? assert.fail(`no record for ${id}: ${JSON.stringify(want(run))}`);

const providerError = (detail: string, cause?: number | "connection" | "quota" | "login"): ChildDeath =>
  ({ kind: "model-error", detail, ...(cause === undefined ? {} : { cause }) });
const DOWN = providerError("service unavailable", 503);

function settledBy(death: ChildDeath, turns?: (prompt: string) => readonly Turn[]): JsonObject {
  let run = opened([{ id: "a", type: "agent", goal: "answer", retry: { transient: 0, bounded: 0 } }]);
  const [prompt] = want(run).prompts;
  assert.ok(prompt !== undefined, "the agent is asked");
  const ended: Round = { state: "ended", endedAtMs: 0, turns: turns === undefined ? [user(prompt.text)] : turns(prompt.text), death };
  run = next(run, { rounds: { [prompt.id]: ended } }, host(0));
  return row(run, "a");
}

test("a step that names no retry is asked again twice for a provider that is down, and waits 2 s then 4 s", () => {
  let run = opened([{ id: "a", type: "agent", goal: "answer" }]);
  const at: number[] = [];
  let nowMs = 0;
  for (let pass = 0; pass < 20 && want(run).result === undefined; pass += 1) {
    const [prompt] = want(run).prompts;
    if (prompt === undefined) {
      nowMs = want(run).wakeAtMs ?? assert.fail(`neither asked nor waiting: ${JSON.stringify(want(run))}`);
      run = next(run, { rounds: {} }, host(nowMs));
      continue;
    }
    at.push(nowMs);
    run = next(run, { rounds: { [prompt.id]: { state: "ended", endedAtMs: nowMs, turns: [user(prompt.text)], death: DOWN } } }, host(nowMs));
  }
  assert.deepEqual(at, [0, 2000, 6000], "asked at once, then after 2 s, then after 4 s more");
  const record = row(run, "a");
  assert.deepEqual([record["status"], record["errorClass"], record["attempts"]], ["failed", "transport_exhausted", 3], JSON.stringify(record));
});

test("a step that names no retry is asked no more once its provider has answered a round", () => {
  let run = opened([{ id: "a", type: "agent", goal: "answer" }]);
  const [prompt] = want(run).prompts;
  assert.ok(prompt !== undefined, "the agent is asked");
  const served: Round = { state: "ended", endedAtMs: 0, turns: [user(prompt.text), says("let me think")], death: DOWN };
  run = next(run, { rounds: { [prompt.id]: served } }, host(0));
  assert.deepEqual(asked(run), [], "nothing is asked again");
  const record = row(run, "a");
  assert.deepEqual([record["status"], record["errorClass"], record["attempts"]], ["failed", "transport", 1], JSON.stringify(record));
});

const CLASSES: readonly (readonly [string, ChildDeath, string])[] = [
  ["a 503", providerError("service unavailable", 503), "transport"],
  ["a 503 with no body", providerError("status code (no body)", 503), "transport"],
  ["a 502", providerError("bad gateway", 502), "transport"],
  ["a 504", providerError("gateway timeout", 504), "transport"],
  ["a 500", providerError("internal error", 500), "transport"],
  ["a 408", providerError("request timeout", 408), "transport"],
  ["a connection that reset", providerError("fetch failed", "connection"), "transport"],
  ["a 429 that names a pause", providerError("Rate limit reached for gpt on tokens per min. Try again in 12s.", 429), "transport"],
  ["a 429 that names a spent quota", providerError("Rate limit error: insufficient_quota", 429), "quota_exhausted"],
  ["a 429 for a usage limit", providerError("You have hit your usage limit (plus plan). Try again in ~5 min.", 429), "quota_exhausted"],
  ["a 400", providerError("bad request", 400), "provider_400"],
  ["a 404", providerError("model not found", 404), "unresolved_model"],
  ["a 401 whose harness says that it has no login", providerError("not logged in: run claude auth login", "login"), "not_logged_in"],
  ["a 401 with no harness to say so", providerError("unauthorized", 401), "unknown"],
];

for (const [name, death, expected] of CLASSES) {
  test(`${name} is ${expected}`, () => {
    const record = settledBy(death);
    assert.equal(record["errorClass"], expected, JSON.stringify(record));
  });
}

test("a step that asks for generous retry is not asked again when its harness has no login", () => {
  let run = opened([{ id: "a", type: "agent", goal: "answer", retry: { transient: 5, bounded: 5 } }]);
  const [prompt] = want(run).prompts;
  assert.ok(prompt !== undefined, "the agent is asked");
  const death: ChildDeath = { kind: "model-error", detail: "not logged in: run claude auth login", cause: "login" };
  run = next(run, { rounds: { [prompt.id]: { state: "ended", endedAtMs: 0, turns: [user(prompt.text)], death } } }, host(0));
  assert.deepEqual(asked(run), [], "nothing is asked again");
  const record = row(run, "a");
  assert.deepEqual([record["status"], record["errorClass"], record["attempts"], record["error"]],
    ["failed", "not_logged_in", 1, "model error: not logged in: run claude auth login"], JSON.stringify(record));
});

test("a provider's error keeps every line it gave, joined by |", () => {
  const record = settledBy(providerError("Try again later: the model is overloaded\nHTTP 503 from the gateway", 503));
  assert.equal(record["error"], "model error: Try again later: the model is overloaded | HTTP 503 from the gateway", JSON.stringify(record));
});

test("a bounded re-drive whose wait and wall passed with no driver is asked once, with a full wall, and counted once", () => {
  let run = opened([{ id: "n", type: "agent", goal: "answer", timeout: 1, retry: { bounded: 2 }, schema: { type: "object", required: ["n"] } }]);
  const [first] = want(run).prompts;
  assert.ok(first !== undefined, "the opening prompt");
  // The round does tool work and its wall falls at 1 s: the re-drive is owed from 5 s, and its wall is armed a whole wall past the wait.
  const worked: Round = { state: "running", turns: [user(first.text), call()] };
  run = next(run, { rounds: { [first.id]: worked } }, host(1000));
  assert.deepEqual([asked(run).length, want(run).waiting.length, want(run).wakeAtMs], [0, 1, 6000], JSON.stringify(want(run)));

  // The driver died in the wait and a later one takes the run up at 7.2 s, past the wait and the wall behind it.
  run = next(run, { rounds: {} }, host(7200));
  const [again] = want(run).prompts;
  assert.ok(again !== undefined, "the re-drive is asked once the driver is back");
  assert.equal(again.id, "n#0/2", "it is the second attempt");
  assert.equal(want(run).wakeAtMs, 8200, "with the whole wall again, counted from its prompt");

  run = next(run, { rounds: { [again.id]: { state: "ended", endedAtMs: 8000, turns: [user(again.text), call(), says(ANSWER)] } } }, host(8000));
  const record = row(run, "n");
  assert.deepEqual([record["status"], record["output"], record["attempts"]], ["done", { n: 1 }, 2], JSON.stringify(record));
});

test("a child that has answered when its wall falls ends partial timeout with its answer, and one that has not ends failed timeout", () => {
  const graph = (retry: JsonObject): JsonObject[] => [{ id: "n", type: "agent", goal: "answer", timeout: 1, retry, schema: { type: "object", required: ["n"] } }];
  let silent = opened(graph({ bounded: 0 }));
  const [firstSilent] = want(silent).prompts;
  assert.ok(firstSilent !== undefined, "the opening prompt");
  silent = next(silent, { rounds: { [firstSilent.id]: { state: "running", turns: [user(firstSilent.text)] } } }, host(1000));
  const failed = row(silent, "n");
  assert.deepEqual([failed["status"], failed["errorClass"], failed["output"]], ["failed", "timeout", undefined], JSON.stringify(failed));

  let answered = opened(graph({ bounded: 1 }));
  const [firstAnswered] = want(answered).prompts;
  assert.ok(firstAnswered !== undefined, "the opening prompt");
  answered = next(answered, { rounds: { [firstAnswered.id]: { state: "running", turns: [user(firstAnswered.text), says(ANSWER)] } } }, host(1000));
  const partial = row(answered, "n");
  assert.deepEqual([partial["status"], partial["errorClass"], partial["output"]], ["partial", "timeout", { n: 1 }], JSON.stringify(partial));
});

test("a child past its ceiling when its wall falls ends with the ceiling, and is not asked again", () => {
  const cases: readonly (readonly [JsonObject, (text: string) => readonly Turn[], RegExp])[] = [
    [{ max_api_calls: 1 }, (text) => [user(text), call(), call(0)], /max_api_calls=1;.* api_calls=2 at the sample/u],
    [{ max_input_tokens: 99 }, (text) => [user(text), call(100)], /max_input_tokens=99;.* input_tokens=100 at the sample/u],
  ];
  for (const [bounds, turns, error] of cases) {
    let run = opened([{ id: "a", type: "agent", goal: "answer", timeout: 1, retry: { transient: 1, bounded: 1 }, ...bounds }]);
    const [prompt] = want(run).prompts;
    assert.ok(prompt !== undefined, "the opening prompt");
    run = next(run, { rounds: { [prompt.id]: { state: "running", turns: turns(prompt.text) } } }, host(1000));
    assert.deepEqual([asked(run).length, want(run).waiting.length], [0, 0], `driven no further: ${JSON.stringify(want(run))}`);
    const record = row(run, "a");
    assert.deepEqual([record["status"], record["errorClass"], record["output"], record["attempts"]], ["failed", "ceiling_exceeded", undefined, 1], JSON.stringify(record));
    assert.match(String(record["error"]), error);
  }
});

test("the model and the restart limit of a launch are stored with the run and hold for the drivers after it", () => {
  const run = opened([{ id: "a", type: "agent", goal: "answer", timeout: 30 }], { restartLimit: 1 });
  assert.deepEqual(run.launch.model, SEAT, "the seat rides with the run");
  assert.equal(run.launch.restartLimit, 1, "and the restart limit with it");
  assert.deepEqual(want(run).prompts[0]?.launch.model, SEAT, "the prompt is launched on the run's seat");
  const takenUp = resumed(run, 1000);
  assert.deepEqual([takenUp.launch.model, takenUp.launch.restartLimit], [SEAT, 1], "a later driver takes the same launch up");

  const ids: string[] = [];
  let current = run;
  for (let pass = 0; pass < 10 && want(current).result === undefined; pass += 1) {
    const [prompt] = want(current).prompts;
    assert.ok(prompt !== undefined, `the agent is asked again though the limit is spent: ${JSON.stringify(want(current).records)}`);
    ids.push(prompt.id);
    current = next(current, { rounds: { [prompt.id]: { state: "ended", endedAtMs: 100, turns: [user(prompt.text)], death: { kind: "interrupted", detail: "host restart" } } } }, host(100));
  }
  assert.deepEqual(ids, ["a#0/1", "a#0/2"], "re-admitted once, and not again");
  const record = row(current, "a");
  assert.deepEqual([record["status"], record["errorClass"], record["attempts"], record["resumed"]], ["failed", "crashed", 2, 1], JSON.stringify(record));
});
