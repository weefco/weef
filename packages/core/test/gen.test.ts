import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { gauntletCase, mutateDoc, rng, shrinkDoc } from "./support/gen.ts";

test("one seed is one graph: the same seed gives the same document, another seed another", () => {
  for (const seed of [1, 2, 3, 7919, 1_000_003, 0]) {
    assert.deepEqual(gauntletCase(seed, 9), gauntletCase(seed, 9), `seed ${String(seed)} repeats exactly`);
  }
  assert.notDeepEqual(gauntletCase(1, 9).graph, gauntletCase(2, 9).graph, "the seed picks the graph");
});

test("a mutated document is a different document every time", () => {
  for (let i = 0; i < 200; i += 1) {
    const { graph } = gauntletCase(i * 104_729 + 11, 3 + (i % 18));
    assert.notDeepEqual(mutateDoc(rng(i * 7 + 3), graph), graph, `mutation ${String(i)} changed nothing`);
  }
});

const joinOverWideFan = (doc: JsonObject): boolean => {
  const nodes = ((doc["nodes"] as JsonValue[] | undefined) ?? []).map((node) => node as JsonObject);
  const wide = new Set(nodes.filter((n) => (((n["fanout"] as JsonObject | undefined)?.["items"] as JsonValue[] | undefined)?.length ?? 0) >= 3)
    .map((n) => String(n["id"])));
  return nodes.some((node) => {
    if (node["type"] !== "join") return false;
    const after = ((node["after"] as JsonValue[] | undefined) ?? []).map(String);
    return Object.values((node["keys"] as JsonObject | undefined) ?? {}).some(
      (v) => typeof v === "string" && v.includes(".") && wide.has(v.slice(0, v.indexOf(".")))
        && after.includes(v.slice(0, v.indexOf("."))),
    );
  });
};

const planted = (): JsonObject => ({
  name: "planted",
  result: "j",
  nodes: [
    { id: "a0", type: "agent", goal: "one" },
    { id: "a1", type: "agent", goal: "two", after: ["a0"] },
    { id: "big", type: "agent", goal: "wide", after: ["a1"], fanout: { goal: "do {item}", items: ["i0", "i1", "i2", "i3"] } },
    { id: "a2", type: "agent", goal: "three", after: ["big"] },
    { id: "j", type: "join", after: ["big", "a2"], keys: { wide: "big.items" }, wait: "terminal" },
  ],
});

test("the shrinker reaches the planted failure inside its tries, and a bound run says it was capped", () => {
  const first = shrinkDoc(planted(), joinOverWideFan, 200);
  assert.ok(joinOverWideFan(first.doc), "the document the shrinker kept still fails");
  assert.equal(first.capped, false, "the planted case is well inside the cap");
  assert.ok(first.evals <= 200, `it spent ${String(first.evals)} tries of the 200 it may have`);
  assert.deepEqual(first.doc, {
    nodes: [
      { id: "big", type: "agent", fanout: { goal: "", items: ["", "", ""] } },
      { id: "j", type: "join", after: ["big"], keys: { wide: "big.items" } },
    ],
  }, "the two nodes the law is about, three empty items, and nothing else the law can read");
  const again = shrinkDoc(first.doc, joinOverWideFan, 200);
  assert.deepEqual(again.doc, first.doc, "a minimal case shrinks to itself");
  assert.ok(again.evals < first.evals, `re-shrinking a minimum is cheap: ${String(again.evals)} vs ${String(first.evals)}`);
  const bound = shrinkDoc(planted(), joinOverWideFan, 3);
  assert.equal(bound.evals, 3, "the cap is the number of oracle calls, exactly");
  assert.equal(bound.capped, true, "and a bound run says so rather than returning a lie");
});
