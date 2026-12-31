import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { next, spoke, want, type ChildDeath, type Round, type Turn } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { hostAtMs } from "./support/simulate.ts";
const WINDOW_S = 3;
const LATE_S = WINDOW_S + 1;
const LOOKS_S = [WINDOW_S, LATE_S, 60];

const PROMPT: Turn = { role: "user", parts: [{ kind: "text", text: "do b" }], answered: true, inputTokens: 0 };
const ANSWER = spoke(answerFence({ n: 1 }));
const COMMAND: readonly Turn[] = [
  { role: "assistant", parts: [{ kind: "text", text: "looking" }, { kind: "toolCall" }], answered: true, inputTokens: 0 },
  { role: "tool", parts: [{ kind: "text", text: "output of the command" }], answered: true, inputTokens: 0 },
];
const BEFORE: Readonly<Record<string, readonly Turn[]>> = {
  "nothing": [], "words and a command": COMMAND, "two commands": [...COMMAND, ...COMMAND], "words": spoke("on it"), "an answer": ANSWER,
};
const AFTER: Readonly<Record<string, { readonly wallS?: number; readonly saysMore?: readonly Turn[]; readonly ends?: { readonly says: readonly Turn[]; readonly death?: ChildDeath } }>> = {
  "still runs": {},
  "runs on and says more": { saysMore: COMMAND },
  "meets its wall": { wallS: LATE_S },
  "answers": { ends: { says: ANSWER } },
  "dies as it answers": { ends: { says: ANSWER, death: { kind: "model-error", detail: "boom" } } },
  "is cut off": { ends: { says: [], death: { kind: "interrupted", detail: "restart" } } },
};

function rowOf(before: readonly Turn[], { wallS = 1000, saysMore = [], ends }: (typeof AFTER)[string], lookS: number): JsonObject | undefined {
  const fan = { id: "fan", type: "agent", timeout: wallS, retry: { bounded: 0 }, fanout: { goal: "do {item}", items: ["a", "b"], quorum: 1, quorum_drain_s: WINDOW_S } };
  const launch = runLaunch({ graph: { name: "row-words", nodes: [fan], result: "fan" } },
    { model: { provider: "test", modelId: "test" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 2 } });
  let run = next(openLaunch(launch, "/run", hostAtMs(0)), { rounds: { "fan#0/1": { state: "ended", turns: ANSWER, endedAtMs: 0 } } }, hostAtMs(0));
  const turns = [PROMPT, ...before];
  const round: Round = ends === undefined || lookS < LATE_S ? { state: "running", turns }
    : { state: "ended", turns: [...turns, ...ends.says], endedAtMs: LATE_S * 1000, death: ends.death };
  for (let wakes = 0; wakes < 3 && want(run).result === undefined; wakes += 1) {
    // The first of these wakes writes the row, and what the item says after it comes too late.
    const now = wakes === 0 ? round : { ...round, turns: [...round.turns, ...saysMore] };
    run = next(run, { rounds: { "fan#1/1": now } }, hostAtMs(lookS * 1000));
  }
  const record = want(run).result?.records["fan" as never] as { readonly output: { readonly all_results: readonly JsonObject[] } } | undefined;
  return record?.output.all_results[1];
}

for (const [after, late] of Object.entries(AFTER)) {
  test(`a cancelled row holds the words from before the deadline and no others, when the item ${after} after it`, () => {
    for (const [name, before] of Object.entries(BEFORE)) {
      // A reply that calls no command ends its round, so nothing but the wall comes after it.
      if ((late.ends !== undefined || late.saysMore !== undefined) && before.at(-1)?.role === "assistant") continue;
      const said = before.flatMap(({ role, parts }) => role === "assistant" ? parts.flatMap((part) => part.kind === "text" ? [part.text] : []) : []).join("");
      for (const lookS of LOOKS_S) {
        const row = rowOf(before, late, lookS);
        const at = `${name}, looked at after ${String(lookS)} s`;
        assert.equal(row?.["error_class"], "cancelled", at);
        assert.deepEqual(row["cancel_evidence"], { log_bytes: said.length, work_files: 0, agent_visible_output: said !== "" }, at);
        assert.deepEqual(row["output"], name === "an answer" ? { n: 1 } : undefined, at);
      }
    }
  });
}
