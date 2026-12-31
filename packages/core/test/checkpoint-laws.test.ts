import assert from "node:assert/strict";
import test from "node:test";
import { asRunRecords, checkpointUnchanged, decodeWave, encodeWave, liveChildOf, spawnKeyOf, type RunWave, type WaveState } from "../src/engine/run-state.ts";
import type { Cell } from "../src/engine/fan-cell.ts";
import type { FanoutItem } from "../src/engine/fanout.ts";
import { FP_RULE_VERSION } from "../src/engine/fingerprint.ts";
import { nodeId } from "../src/grammar/wire.ts";
import { genWave, rng } from "./support/gen.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { typedGraph } from "./support/simulate.ts";

const { graph } = typedGraph({ name: "checkpoint", nodes: [{ id: "a", type: "agent", goal: "g" }] });

const EMPTY: WaveState = {
  graph, records: new Map(), live: new Map(), rows: new Map(), plans: new Map(), drain: new Map(), cells: new Map(), paid: new Map(),
};

const id = nodeId("a");
const stamp = { efp: "0f1e2d3c4b5a6978", fpRuleVersion: FP_RULE_VERSION };
const ROW: FanoutItem = { kind: "cancelled", item: "x", error: "stopped before launch" };
const CELL: Cell = {
  fan: id, partner: id, batch: 1, dispatched: 1, next: 2, pending: [], planned: [],
  finals: [{ batch: 1, items: [0], status: "done", error_class: null }], inflight: 0, inputs: "", disabled: false,
};

/** The mapped type makes the compiler name any table of `WaveState` that has no change here. */
const TOUCHED: { readonly [K in keyof WaveState]-?: () => WaveState } = {
  graph: () => EMPTY,
  records: () => ({ ...EMPTY, records: new Map([[id, { status: "done", output: null, ...stamp }]]) }),
  live: () => ({ ...EMPTY, live: new Map([[spawnKeyOf(id, 0), liveChildOf(spawnKeyOf(id, 0), graph)]]) }),
  rows: () => ({ ...EMPTY, rows: new Map([[id, new Map([[0, ROW]])]]) }),
  plans: () => ({ ...EMPTY, plans: new Map([[id, { total: 2, stopStartingAt: undefined, items: ["a", "b"] }]]) }),
  drain: () => ({ ...EMPTY, drain: new Map([[id, { deadlineMs: 1_700_000_060_000 }]]) }),
  cells: () => ({ ...EMPTY, cells: new Map([[id, CELL]]) }),
  paid: () => ({ ...EMPTY, paid: new Map([[id, { spend: 1, attempts: 1 }]]) }),
  aborted: () => ({ ...EMPTY, aborted: "a died" }),
  abortedTail: () => ({ ...EMPTY, abortedTail: new Set([id]) }),
  stopped: () => ({ ...EMPTY, stopped: true }),
};

test("checkpointUnchanged sees a change in every table of the wave, one table at a time", () => {
  assert.equal(checkpointUnchanged(encodeWave(EMPTY), encodeWave(EMPTY)), true,
    "two empty encodings are one checkpoint");
  for (const [table, touch] of Object.entries(TOUCHED)) {
    if (table === "graph") continue;
    assert.equal(checkpointUnchanged(encodeWave(EMPTY), encodeWave(touch())), false,
      `a change in the '${table}' table was called a wake that decided nothing`);
    assert.equal(checkpointUnchanged(encodeWave(touch()), encodeWave(EMPTY)), false,
      `an emptied '${table}' table was called a wake that decided nothing`);
  }
});

test("for a wave gen.ts makes, decode, encode, decode gives the same wave and the same bytes", () => {
  const seed = Number(process.env["GAUNTLET_SEED"] ?? "20261124");
  const cases = Number(process.env["GAUNTLET_CASES"] ?? "250");
  const r = rng(seed);
  for (let k = 0; k < cases; k += 1) {
    const { wave } = genWave(r, 4 + (k % 9));
    const stored = encodeWave(wave);
    const decoded = decodeWave(stored, wave.graph);
    const again = encodeWave(decoded);
    assert.deepEqual(again, stored, `case ${String(k)}: the bytes changed on a decode`);
    assert.equal(JSON.stringify(again), JSON.stringify(stored), `case ${String(k)}: the byte order changed`);
    assert.deepEqual(encodeWave(decodeWave(again, wave.graph)), stored, `case ${String(k)}: a second round changed the wave`);
  }
});

function storedWith(fields: JsonObject): RunWave {
  const records = { a: { status: "done", output: null, efp: stamp.efp, fp_rule_version: stamp.fpRuleVersion, ...fields } };
  return { ...encodeWave(EMPTY), records: records as unknown as RunWave["records"] };
}

test("a stored record with a class word weef does not know is refused, naming the step and the word", () => {
  decodeWave(storedWith({}), graph); // the record and its class words are one weef writes and reads
  for (const field of ["errorClass", "caughtErrorClass"]) {
    for (const word of ["undecided", "cancelled_ish"]) {
      let thrown: unknown;
      try { decodeWave(storedWith({ [field]: word }), graph); } catch (error) { thrown = error; }
      assert.ok(thrown instanceof Error, `${field} '${word}' was read as a record`);
      assert.equal(thrown.message.includes("\n"), false, "the refusal is one line");
      assert.match(thrown.message, new RegExp(`'a' whose ${field} is not one of ours: '${word}'$`, "u"),
        `the refusal names the step and the word: ${thrown.message}`);
      // The other reader of stored records asks the same question and gives the same answer.
      let other: unknown;
      try { asRunRecords(storedWith({ [field]: word }) as unknown as JsonObject); } catch (error) { other = error; }
      assert.ok(other instanceof Error, `${field} '${word}' was read by asRunRecords`);
      assert.equal((other as Error).message, thrown.message);
    }
  }
});
