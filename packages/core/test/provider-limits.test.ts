import assert from "node:assert/strict";
import test from "node:test";
import { hostEnv, next, open, want, type Host, type Round } from "../src/index.ts";
import type { ChildDeath } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";

import { NO_FILES } from "./support/simulate.ts";
const host = (nowMs: number): Host => ({
  nowMs, draw: () => 0, files: NO_FILES,
});

const GRAPH: JsonObject = {
  name: "limits",
  nodes: [{ id: "a", type: "agent", goal: "answer", retry: { transient: 1, bounded: 0 } }],
  result: "a",
};

function played(death: ChildDeath): { readonly asks: number; readonly record: JsonObject } {
  const door = open(GRAPH, { env: hostEnv(), model: { provider: "test", modelId: "test" }, runDir: "/weef-limits" }, host(0));
  assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
  let run = door.run;
  let nowMs = 0;
  let asks = 0;
  for (let pass = 0; pass < 100; pass += 1) {
    const { prompts, result } = want(run);
    if (result !== undefined) {
      return { asks, record: (result.records as unknown as Record<string, JsonObject>)["a"] ?? {} };
    }
    const rounds: Record<string, Round> = {};
    for (const { id } of prompts) {
      asks += 1;
      rounds[id] = { state: "ended", endedAtMs: nowMs, turns: [], death };
    }
    run = next(run, { rounds }, host(nowMs));
    nowMs = run.wakeAtMs ?? nowMs;
  }
  throw new Error("played: no verdict in 100 passes");
}

const RATE_LIMIT = "Rate limit reached for gpt on tokens per min. Try again in 12s.";
const USAGE_LIMIT = "usage limit reached";

const ASKED_AGAIN: readonly (readonly [string, string])[] = [
  ["Rate limit reached for gpt on tokens per min. Try again in 12s.", RATE_LIMIT],
  ["Rate limit reached for gpt on tokens per min.", "Rate limit reached for gpt on tokens per min."],
  ["a wait of seconds, with no other word of a limit", "Please slow down; try again in 12s."],
  ["a wait of seconds written out", "Please slow down; try again in 12 seconds."],
  ["a limit is reached for seconds", "TPM limit reached, try again in 7.5s"],
];

for (const [name, detail] of ASKED_AGAIN) {
  test(`a 429 that says ${name} is asked again`, () => {
    const { asks, record } = played({ kind: "model-error", detail, cause: 429 });
    assert.equal(asks, 2, JSON.stringify(record));
    assert.equal(record["errorClass"], "transport_exhausted", JSON.stringify(record));
  });
}

const ASKED_ONCE: readonly (readonly [string, string])[] = [
  ["usage limit reached", USAGE_LIMIT],
  ["5-hour limit reached", "5-hour limit reached ∙ resets 3am"],
  ["Weekly limit reached", "Weekly limit reached"],
  ["quota exceeded", "quota exceeded"],
  ["insufficient_quota", "insufficient_quota"],
  ["usage limit reached beside words of a passing limit", `${RATE_LIMIT} usage limit reached`],
  ["quota exceeded beside words of a passing limit", "quota exceeded for this project; rate limit reached, try again in 30s"],
  ["a usage limit with a reset horizon", "You have hit your ChatGPT usage limit (plus plan). Try again in ~5 min."],
];

for (const [name, detail] of ASKED_ONCE) {
  test(`a 429 that says ${name} is not asked again`, () => {
    const { asks, record } = played({ kind: "model-error", detail, cause: 429 });
    assert.equal(asks, 1, JSON.stringify(record));
    assert.equal(record["errorClass"], "quota_exhausted", JSON.stringify(record));
  });
}
