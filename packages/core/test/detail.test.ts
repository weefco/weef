// A document is decoded once, however many of its steps a reader asks for: a page that draws every
// step of an over run must not decode the whole wave again for each one.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { detail, view, type Run } from "../src/index.ts";
import { rng } from "./support/gen.ts";
import { simulate, typedGraph, type MemoryStore } from "./support/simulate.ts";

test("view and two steps of one document read its wave once", () => {
  const source: JsonObject = {
    name: "decoded", nodes: [
      { id: "a", type: "echo", output: { n: 1 } },
      { id: "b", type: "echo", output: { n: 2 }, after: ["a"] },
    ],
  };
  const { graph, wire } = typedGraph(source);
  const store: MemoryStore = { children: [] };
  simulate({ name: "decoded", graph, wire, trace: {}, script: { node_timeout: 60, concurrency: 4, item_concurrency: 8 } }, 1_700_000_000_000, store);
  const run = store.run as Run;
  let waves = 0;
  const counted = Object.defineProperty({ ...run }, "wave", {
    get: (): Run["wave"] => { waves += 1; return run.wave; },
  }) as Run;
  assert.equal(view(counted).steps.length, 2);
  assert.equal(detail(counted, "a")?.record?.["output"] !== undefined, true);
  assert.equal(detail(counted, "b")?.record?.["output"] !== undefined, true);
  assert.equal(waves, 1, "the wave of one document was decoded more than once");
});

test("the decodes of one document do not grow with its steps or its shape", () => {
  for (let seed = 0; seed < 40; seed += 1) {
    const r = rng(seed * 7919 + 13);
    const steps = 1 + r.int(24);
    const nodes = Array.from({ length: steps }, (_, i) => {
      const before = i === 0 ? [] : Array.from({ length: i }, (_, j) => j).filter(() => r.chance(0.3)).map((j) => `s${String(j)}`);
      return { id: `s${String(i)}`, type: "echo", output: { n: i }, ...(before.length === 0 ? {} : { after: before }) };
    });
    const source: JsonObject = { name: "sized", nodes };
    const { graph, wire } = typedGraph(source);
    const store: MemoryStore = { children: [] };
    simulate({ name: "sized", graph, wire, trace: {}, script: { node_timeout: 60, concurrency: 1 + r.int(8), item_concurrency: 8 } }, 1_700_000_000_000, store);
    const run = store.run as Run;
    let waves = 0;
    const counted = Object.defineProperty({ ...run }, "wave", {
      get: (): Run["wave"] => { waves += 1; return run.wave; },
    }) as Run;
    assert.equal(view(counted).steps.length, steps);
    for (let i = 0; i < steps; i += 1) assert.notEqual(detail(counted, `s${String(i)}`)?.record?.["output"], undefined);
    assert.equal(waves, 1, `seed ${String(seed)}: a run of ${String(steps)} steps decoded its wave ${String(waves)} times`);
  }
});
