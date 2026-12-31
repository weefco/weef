// An ordinary step's answer has no `items`: `<step>.items` exists only for a fan-out's rows, and
// only the graph says which step fans out.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { RUN_DIR, simulate, typedGraph, type MemoryStore } from "./support/simulate.ts";

const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "answer", after: ["from"], ...more });
const ORDINARY = agent("from", { after: [] });
const FAN = agent("from", { after: [], fanout: { items: ["a"] } });

/** Every way a step reads another's `items`, and how the step ends when there are none. */
const READERS: readonly (readonly [string, JsonObject, string])[] = [
  ["a condition", agent("reads", { when: "out.from.items.0.ok == 1" }), "skipped"],
  ["inputs", agent("reads", { inputs: ["from.items"] }), "failed"],
  ["requires", agent("reads", { requires: { from: ["items"] } }), "failed"],
  ["a join key", { id: "reads", type: "join", after: ["from"], keys: { items: "from.items" } }, "failed"],
  ["items_from", agent("reads", { goal: "do {item}", fanout: { items_from: "from.items" } }), "failed"],
];

function run(from: JsonObject, reader: JsonObject) {
  const { graph, wire } = typedGraph({ name: "ordinary", nodes: [from, reader] });
  const answer = from === FAN ? { ok: 1 } : { all_results: [{ status: "done", output: { ok: 1 } }] };
  const store: MemoryStore = { children: [] };
  const { trace } = simulate({ name: "ordinary", graph, wire, trace: {},
    script: { node_timeout: 60, concurrency: 4, item_concurrency: 8, agents: { from: { answer }, "*": { answer: { ok: 1 } } } } }, 1_700_000_000_000, store);
  return {
    status: String((trace["nodes"] as Record<string, JsonObject>)["reads"]?.["status"]),
    files: [...store.files?.keys() ?? []].filter((path) => path.startsWith(`${RUN_DIR}/nodes/from.`)).map((path) => path.slice(RUN_DIR.length + 1)).sort(),
  };
}

for (const [title, reader, without] of READERS) {
  test(`${title}: an ordinary answer has no items, and a fan-out has`, () => {
    assert.deepEqual([run(ORDINARY, reader).status, run(FAN, reader).status], [without, "done"]);
  });
}

test("only a fan-out leaves a record file for each item", () => {
  const reader = agent("reads");
  assert.deepEqual([run(ORDINARY, reader).files, run(FAN, reader).files], [["nodes/from.json"], ["nodes/from.0.json", "nodes/from.json"]]);
});
