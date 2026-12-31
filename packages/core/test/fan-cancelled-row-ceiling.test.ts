import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { next, spoke, want, type Round, type Turn } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { hostAtMs } from "./support/simulate.ts";
const WINDOW_S = 3;
const WALL_S = 4;
const LAST_WORDS = "nearly there";
const TURNS: readonly Turn[] = [
  { role: "user", parts: [{ kind: "text", text: "do b" }], answered: true, inputTokens: 0 },
  { role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: 5 },
  { role: "tool", parts: [{ kind: "text", text: "output of the command" }], answered: true, inputTokens: 0 },
  ...spoke(LAST_WORDS),
];

function evidenceAt(lookS: number, ceiling: JsonObject): unknown {
  const fan = { id: "fan", type: "agent", timeout: WALL_S, retry: { bounded: 0 }, ...ceiling, goal: "do {item}", fanout: { items: ["a", "b"], quorum: 1, quorum_drain_s: WINDOW_S } };
  const launch = runLaunch({ graph: { name: "row-ceiling", nodes: [fan], result: "fan" } },
    { model: { provider: "test", modelId: "test" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 2 } });
  const first: Round = { state: "ended", turns: spoke(answerFence({ n: 1 })), endedAtMs: 0 };
  let run = next(openLaunch(launch, "/run", hostAtMs(0)), { rounds: { "fan#0/1": first } }, hostAtMs(0));
  for (let wakes = 0; wakes < 3 && want(run).result === undefined; wakes += 1) run = next(run, { rounds: { "fan#1/1": { state: "running", turns: TURNS } } }, hostAtMs(lookS * 1000));
  const record = want(run).result?.records["fan" as never] as { readonly output: { readonly all_results: readonly JsonObject[] } } | undefined;
  return record?.output.all_results[1]?.["cancel_evidence"];
}

for (const ceiling of [{ max_api_calls: 1 }, { max_input_tokens: 4 }]) {
  test(`a cancelled row keeps the last words of an item past its ${Object.keys(ceiling).join()} that its wall ended`, () => {
    for (const lookS of [WINDOW_S, WALL_S, 60]) {
      assert.deepEqual(evidenceAt(lookS, ceiling), { log_bytes: LAST_WORDS.length, work_files: 0, agent_visible_output: true }, `looked at after ${String(lookS)} s`);
    }
  });
}
