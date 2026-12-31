// A step that failed is asked again by a retry, and nothing of the run then hangs on what it had answered: the document is the one that
// any other answer would have led to. Answers are drawn from all of JSON, with the names that the engine writes into its own records.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "../src/grammar/types.ts";
import { hostEnv, next, open, tell, want, type Host, type Round, type Run, type Turn } from "../src/index.ts";
import { rng, type Rng } from "./support/gen.ts";
import { NO_FILES } from "./support/simulate.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "300");
const NAMES = ["all_results", "failed_items", "cancelled_items", "batches", "status", "error_class", "item", "output", "verdict", "n"] as const;

function anything(r: Rng, depth: number): JsonValue {
  const kind = r.int(depth === 0 ? 5 : 8);
  if (kind < 5) return r.pick<JsonValue>([null, 0, true, "done", "failed"]);
  if (kind === 5) return Array.from({ length: r.int(3) }, () => anything(r, depth - 1));
  return Object.fromEntries(Array.from({ length: 1 + r.int(3) }, () => [r.pick(NAMES), anything(r, depth - 1)]));
}

/** The document after a step that gave this answer, and said that its work failed, was asked again. */
function askedAgain(answer: JsonValue): string {
  let nowMs = 0;
  const host = (): Host => ({ nowMs: nowMs += 1, draw: () => 0, files: NO_FILES });
  const door = open({ name: "again", nodes: [{ id: "a", type: "agent", goal: "g", retry: { transient: 0, bounded: 0 } }, { id: "b", type: "agent", goal: "h", after: ["a"] }] },
    { env: hostEnv(), runDir: "/tmp/weef-again", model: { provider: "p", modelId: "m" } }, host());
  if (!("run" in door)) throw new Error(JSON.stringify(door));
  let run: Run = door.run;
  const says = (role: Turn["role"], text: string): Turn => ({ role, parts: [{ kind: "text", text }], answered: true, inputTokens: 1 });
  const [first] = want(run).prompts;
  assert.ok(first !== undefined);
  const rounds: Record<string, Round> = { [first.id]: { state: "ended", endedAtMs: 1, turns: [says("user", first.text), says("assistant", `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n{"node_outcome": "failure"}`)] } };
  while (run.ended === undefined) run = next(run, { rounds }, host());
  assert.equal(run.wave.records["a" as never]?.["status"], "failed", JSON.stringify(run.wave.records));
  run = next(tell(run, [{ id: "r", do: "retry" }], { rounds }, host()), { rounds }, host());
  assert.deepEqual(want(run).prompts.map(({ key }) => key), ["a#0@1"]);
  return JSON.stringify(run);
}

test("a retry asks a failed step again, and leaves no trace of what it had answered", () => {
  const plain = askedAgain({ n: 1 });
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const r = rng(seed);
    const rows = Array.from({ length: r.int(4) }, () => anything(r, 2));
    const answer = { [r.pick(NAMES)]: anything(r, 3), ...(r.chance(0.6) ? { all_results: rows } : {}) };
    const what = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: ${JSON.stringify(answer)}`;
    let after: string;
    try { after = askedAgain(answer); } catch (cause) { return assert.fail(`${what}: ${String(cause)}`); }
    assert.equal(after, plain, what);
  }
});
