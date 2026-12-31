import assert from "node:assert/strict";
import test from "node:test";
import { asRunInput, asRunRecords, runLaunch, STORED_VERSION } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answer, next, openLaunch, want } from "../src/run.ts";
import { detail, view } from "../src/view.ts";

import { NO_FILES } from "./support/simulate.ts";
const SEAT = { provider: "p", modelId: "m" };

const RUN = runLaunch({ graph: { name: "v", nodes: [{ id: "g", type: "gate", question: "go?" }] } },
  { model: SEAT, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } });

const WHOLE = openLaunch(RUN, "/run", { nowMs: 0, draw: () => 0, files: NO_FILES });

function marked<T extends object>(document: T, v: number | undefined): T {
  const { v: _own, ...rest } = document as T & { v: number };
  return { ...rest, ...(v === undefined ? {} : { v }) } as T;
}

const WAKES: readonly (readonly [string, (v: number | undefined) => unknown])[] = [
  ["a whole run, handed to `next`,", (v) => next(marked(WHOLE, v), { rounds: {} }, { nowMs: 0, draw: () => 0, files: NO_FILES })],
  ["a whole run, handed to `want`,", (v) => want(marked(WHOLE, v))],
  ["a whole run, handed to `answer`,", (v) => answer(marked(WHOLE, v), "g", "yes")],
  ["a whole run, handed to `view`,", (v) => view(marked(WHOLE, v))],
  ["a whole run, handed to `detail`,", (v) => detail(marked(WHOLE, v), "g")],
];

for (const [name, wake] of WAKES) {
  test(`${name} of another version stops the wake, and of this one does not`, () => {
    assert.throws(() => wake(undefined), /an older weef wrote this document/u);
    assert.throws(() => wake(STORED_VERSION + 1), /a newer weef wrote this document/u);
    for (const v of [2, 3, 4, 5, 6, 7, 8.5]) assert.throws(() => wake(v), /an older weef wrote this document/u);
    for (let v = 8; v <= STORED_VERSION; v += 1) wake(v);
  });
}

test("a version 8 document is read, and saving it writes the current version", () => {
  const run = next(marked(WHOLE, STORED_VERSION - 1), { rounds: {} }, { nowMs: 0, draw: () => 0, files: NO_FILES });
  assert.equal(run.v, STORED_VERSION);
});

test("a stored document that is no launch, or holds no table of records, is read as none", () => {
  const stored = (document: object, more: JsonObject = {}): JsonObject => ({ ...JSON.parse(JSON.stringify(document)) as JsonObject, ...more });
  assert.equal(asRunInput(stored(RUN, { graph: "text" })), undefined);
  assert.deepEqual(asRunInput(stored(RUN)), RUN);
  assert.equal(asRunRecords(stored(WHOLE.wave, { records: [1, 2] })), undefined);
  assert.deepEqual(asRunRecords(stored(WHOLE.wave)), {});
});

test("a whole run names its version once", () => {
  assert.equal(JSON.stringify(WHOLE).match(/"v":/gu)?.length, 1);
});
