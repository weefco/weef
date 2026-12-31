import test from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../src/grammar/wire.ts";
import { defHash, efp } from "../src/engine/fingerprint.ts";
import type { JsonObject, JsonValue, NodeId } from "../src/grammar/types.ts";

const idOf = (id: string): NodeId => id as NodeId;

/** The separator a fingerprint's parts are joined with. */
const EFP_SEP = "␟";

/** One value per key a def hash leaves out, in the shape the grammar admits for it. */
const NOT_WORK: readonly (readonly [string, JsonValue])[] = [
  ["max_turns", 4],
  ["timeout", 60],
  ["run_budget", { input_tokens: 10 }],
  ["shape", "recon"],
  ["budget", 5],
  ["concurrency", 3],
  ["item_concurrency", 2],
  ["require_route", true],
  ["route_verified", true],
  ["substrate_substituted", true],
  ["resume_hint", true],
];

const PLAIN: JsonObject = { id: "a", type: "agent", goal: "work" };

const fp = (parts: readonly string[]): string => sha256Hex(parts.join(EFP_SEP)).slice(0, 16);

const node = (id: string, after: readonly string[]): JsonObject =>
  ({ id, type: "agent", goal: `goal ${id}`, after: [...after] });

const byId = (nodes: readonly JsonObject[]): Map<NodeId, JsonObject> =>
  new Map<NodeId, JsonObject>(nodes.map((each) => [idOf(each["id"] as string), each] as const));

test("a budget, a lane width, a route policy and the prompt key are no part of a node's definition", () => {
  for (const [key, value] of NOT_WORK) {
    assert.equal(defHash({ ...PLAIN, [key]: value }), defHash(PLAIN),
      `'${key}' hashed into the def, so a named budget, width or policy re-defined the node`);
  }
});

test("an after cycle answers the cut, in one byte pattern for every shape of cycle", () => {
  const a = node("a", ["b"]);
  const b = node("b", ["a"]);
  const twoRing = byId([a, b]);
  const loopA = node("a", ["a"]);

  // The cut is the node's own def and the `"?"` part and nothing else.
  assert.equal(efp(byId([loopA]), loopA, new Map()), fp([defHash(loopA), "?"]),
    "a self-loop did not answer the cut the reference answers");
  assert.equal(efp(twoRing, a, new Map()), fp([defHash(a), fp([defHash(b), "?"])]),
    "the ancestor the walk came back to contributed something other than the cut");
  assert.notEqual(efp(twoRing, b, new Map()), fp([defHash(b)]),
    "a node inside a cycle fingerprinted as a node with no ancestors");
});

test("a cut walk is never memoized and a clean walk always is", () => {
  const cyclic = byId([node("a", ["b"]), node("b", ["a"])]);
  const cutMemo = new Map<string, string>();
  const before = efp(cyclic, cyclic.get(idOf("a")) as JsonObject, cutMemo);
  cyclic.set(idOf("b"), node("b", []));
  assert.notEqual(efp(cyclic, cyclic.get(idOf("a")) as JsonObject, cutMemo), before,
    "the memo served a value derived from a cut walk after the cycle it was cut on was gone");

  const clean = byId([node("a", ["b"]), node("b", [])]);
  const keptMemo = new Map<string, string>();
  const first = efp(clean, clean.get(idOf("a")) as JsonObject, keptMemo);
  clean.set(idOf("b"), { ...node("b", []), extra: 1 });
  assert.equal(efp(clean, clean.get(idOf("a")) as JsonObject, keptMemo), first,
    "a fingerprint that is a pure function of its node was recomputed off a mutated graph");
});
