import assert from "node:assert/strict";
import test from "node:test";
import { toGraph } from "../src/grammar/parse.ts";

type Doc = Parameters<typeof toGraph>[0];
const doc = (name: string, nodes: number): Doc => ({
  name,
  nodes: Array.from({ length: nodes }, (_, at) => ({ id: `s${String(at + 1)}`, type: "agent", goal: "Say ok." })),
}) as unknown as Doc;

test("a frozen graph is typed once, and every caller is handed the one it kept", () => {
  const one = doc("kept", 1000);
  assert.equal(toGraph(one), toGraph(one), "the same document answers the same typed graph");
  assert.notEqual(toGraph(one), toGraph(doc("kept", 1000)), "another document is typed on its own");
});
