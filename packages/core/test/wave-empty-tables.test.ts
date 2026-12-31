import test from "node:test";
import assert from "node:assert/strict";
import {
  checkpointUnchanged, decodeWave, encodeWave, putRow, rowsOf, type RunWave,
} from "../src/engine/run-state.ts";
import type { FanoutItem } from "../src/engine/fanout.ts";
import type { Graph, NodeId } from "../src/grammar/types.ts";
import { typedGraph } from "./support/simulate.ts";

const GRAPH: Graph = typedGraph({
  name: "empty-tables",
  nodes: [{ id: "fan", type: "agent", goal: "do {item}", fanout: { items_from: "fan.items" } }],
  result: "fan",
}).graph;

const fan = "fan" as NodeId;

const emptyWave = (): RunWave => ({
  records: {}, live: [], rows: {}, drain: {}, cells: {},
});

test("a fan entry stored empty decodes to no rows and costs the checkpoint no bytes", () => {
  const stored: RunWave = { ...emptyWave(), rows: { [fan]: {} } };
  const wave = decodeWave(stored, GRAPH);
  assert.equal(wave.rows.has(fan), false, "a fan with no landed row holds a rows map");
  assert.equal(rowsOf(wave, fan).size, 0, "an empty stored fan entry joined a row");
  assert.deepEqual(encodeWave(wave).rows, {}, "asking a fan for its empty table wrote an entry");

  const landed: FanoutItem = { kind: "child", item: "a", status: "done", output: { n: 1 }, attempts: 1 };
  putRow(wave, fan, 0, landed);
  assert.deepEqual(encodeWave(wave).rows, { [fan]: { "0": landed } },
    "the first row of a fan's borrowed table did not reach the checkpoint");
});

test("decoding and re-encoding an empty wave writes the bytes it read", () => {
  const stored = emptyWave();
  assert.ok(checkpointUnchanged(stored, encodeWave(decodeWave(stored, GRAPH))),
    "an empty wave re-encoded with something joined to one of its tables");
});
