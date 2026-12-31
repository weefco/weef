// A read takes time: a straggler that ends meanwhile is not heard of by that wake, and only its own read says what it ended with and when.
import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import type { JsonObject, JsonValue, NodeId } from "../src/grammar/types.ts";
import { spoke, type RoundEnd } from "../src/index.ts";
import { answered, RunHost } from "./support/run-host.ts";
import { simulate, typedGraph, type MemoryStore } from "./support/simulate.ts";

const FAN = "fan" as NodeId;
const WINDOW_S = 1;
const READ_MS = 10;

const ANSWERED = { turns: spoke(answerFence({ said: true })) };
const FAILED = { turns: spoke("boom"), death: { kind: "model-error", detail: "boom" } } as const;

const ENDINGS: Readonly<Record<string, { readonly end?: { readonly round: Omit<RoundEnd, "endedAtMs">; readonly pastDeadlineMs: number }; readonly row: string }>> = {
  "answered in time": { end: { round: ANSWERED, pastDeadlineMs: -1 }, row: "done" },
  "answered at the deadline": { end: { round: ANSWERED, pastDeadlineMs: 0 }, row: "cancelled" },
  "answered late": { end: { round: ANSWERED, pastDeadlineMs: 1 }, row: "cancelled" },
  "failed in time": { end: { round: FAILED, pastDeadlineMs: -1 }, row: "failed" },
  "failed late": { end: { round: FAILED, pastDeadlineMs: 1 }, row: "cancelled" },
  "still running": { row: "cancelled" },
};

const NAMES = Object.keys(ENDINGS);
const PAIRS = NAMES.flatMap((first) => NAMES.map((second) => [first, second]));
const MIXES = [...PAIRS, ...PAIRS.flatMap((pair) => NAMES.map((third) => [...pair, third]))];

/** As many items answer at once as there are stragglers: together they meet the quorum, and the stragglers take the freed lanes. */
function rowsOf(mix: readonly string[]): unknown[] {
  const width = mix.length;
  const items = [...mix, ...mix].map((_ending, index) => `item ${String(index)}`);
  const { graph, wire } = typedGraph({
    name: "window-stragglers",
    nodes: [{ id: FAN, type: "agent", fanout: { goal: "do {item}", items, quorum: width, quorum_drain_s: WINDOW_S } }],
    result: FAN,
  });
  const agents = Object.fromEntries(items.map((item, index) =>
    [`${FAN}#${String(index)}`, { answer: { item }, ...(index < width ? {} : { sleep_after: 2 * WINDOW_S }) }]));
  const store: MemoryStore = {
    children: [],
    readMs: READ_MS,
    onStart: (child) => {
      const end = ENDINGS[mix[Number(child.key.split("#")[1]) - width] ?? ""]?.end;
      const deadlineMs = store.run?.wave.drain[FAN]?.deadlineMs;
      if (end !== undefined && deadlineMs !== undefined) child.end = { ...end.round, endedAtMs: deadlineMs + end.pastDeadlineMs };
    },
  };
  const { trace } = simulate({ name: "window-stragglers", graph, wire, trace: {},
    script: { concurrency: width, item_concurrency: width, agents } }, undefined, store);
  const fan = (trace["nodes"] as JsonObject)[FAN] as JsonObject;
  const rows = (fan["output"] as JsonObject)["all_results"] as readonly JsonObject[];
  return rows.slice(width).map((row) => row["cancel_evidence"] === undefined ? row["status"] : row["error_class"]);
}

test("every straggler of a closed drain window is judged against its deadline, whichever is read first", () => {
  for (const mix of MIXES) assert.deepEqual(rowsOf(mix), mix.map((ending) => ENDINGS[ending]?.row), mix.join(", "));
});

test("an item that its own wall ended is judged by that wall, however late the wake that finds it", async () => {
  const WALL_S = 4;
  const judged = async (windowS: number, lookS: number): Promise<JsonValue | undefined> => {
    const plan = typedGraph({ name: "walled", nodes: [{ id: FAN, type: "agent", timeout: WALL_S, fanout: { goal: "do {item}", items: ["a", "b"], quorum: 1, quorum_drain_s: windowS } }] });
    const run = new RunHost({ ...plan, width: { nodes: 1, items: 2 } });
    await run.wake(false);
    run.end("fan#0", answered("fan#0"));
    await run.wake(false);
    run.nowMs = lookS * 1000;
    for (let wakes = 0; wakes < 3 && run.verdict === undefined; wakes += 1) await run.wake(false);
    const output = run.checkpoint.records[FAN]?.output as JsonObject;
    return (output["all_results"] as readonly JsonObject[])[1]?.["error_class"];
  };
  for (const [windowS, owed] of [[WALL_S - 1, "cancelled"], [WALL_S, "cancelled"], [WALL_S + 1, "timeout"]] as const) {
    for (const lookS of [Math.min(windowS, WALL_S), 60]) assert.equal(await judged(windowS, lookS), owed, `a window of ${String(windowS)} s, looked at after ${String(lookS)} s`);
  }
});

test("a quorum with no window cancels what still runs the moment it is met", () => {
  const { graph, wire } = typedGraph({
    name: "no-window",
    nodes: [{ id: FAN, type: "agent", fanout: { goal: "do {item}", items: ["fast", "slow"], quorum: 1 } }],
    result: FAN,
  });
  const agents = { [`${FAN}#0`]: { answer: { item: "fast" } }, [`${FAN}#1`]: { answer: { item: "slow" }, sleep_before: 5 } };
  const { trace } = simulate({ name: "no-window", graph, wire, trace: {}, script: { concurrency: 2, item_concurrency: 2, agents } });
  const rows = (((trace["nodes"] as JsonObject)[FAN] as JsonObject)["output"] as JsonObject)["all_results"] as readonly JsonObject[];
  assert.deepEqual(rows.map((row) => [row["status"], row["error_class"], row["cancel_evidence"] !== undefined]),
    [["done", undefined, false], ["failed", "cancelled", true]]);
});
