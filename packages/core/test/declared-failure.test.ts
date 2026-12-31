// An agent may say its own work did not land; its step fails then and is not run again.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, localFiles, open, want } from "../src/index.ts";
import { answerFence } from "../src/engine/answer.ts";
import { simulate, typedGraph } from "./support/simulate.ts";

const FAILED = '{"node_outcome": "failure"}';
const LANDED = '{ "node_outcome" : "success" }';
const BLOCK = answerFence({ n: 1 });

function step(reply: string, more: JsonObject = {}): JsonObject {
  const nodes = [{ id: "a", type: "agent", goal: "do it", ...more }, { id: "b", type: "agent", goal: "go on", after: ["a"] }];
  const { graph, wire } = typedGraph({ name: "says", nodes });
  const { trace } = simulate({ name: "says", graph, wire, trace: {},
    script: { node_timeout: 60, agents: { a: { reply }, b: { answer: { n: 2 } } } } }, 1_700_000_000_000);
  return (trace["nodes"] as Record<string, JsonObject>)["a"] as JsonObject;
}

for (const [title, reply] of [
  ["after its block", `${BLOCK}\n${FAILED}`],
  ["before its block", `${FAILED}\n${BLOCK}`],
  ["with no block at all", FAILED],
  ["once it had said the opposite", `${LANDED}\n${BLOCK}\n${FAILED}`],
] as const) {
  test(`a step fails when its agent says so ${title}`, () => {
    const { status, error_class: errorClass, attempts } = step(reply);
    assert.deepEqual([status, errorClass, attempts ?? 1], ["failed", "declared_failure", 1]);
  });
}

test("a step is done when its agent takes that back, or only speaks of failure", () => {
  for (const reply of [`${FAILED}\n${BLOCK}\n${LANDED}`, `The node_outcome was a failure.\n${BLOCK}`, answerFence({ said: { node_outcome: "failure ahead" } })]) {
    assert.equal(step(reply)["status"], "done", reply);
  }
});

test("on_fail catches such a failure as any other", () => {
  assert.equal(step(`${BLOCK}\n${FAILED}`, { on_fail: "skip" })["status"], "skipped");
});

test("only a step that builds is asked to say so", () => {
  const graph = { name: "asks", nodes: [{ id: "builds", type: "agent", goal: "x", shape: "build" }, { id: "looks", type: "agent", goal: "x", shape: "recon" }, { id: "plain", type: "agent", goal: "x" }] };
  const made = open(graph, { env: hostEnv([]), runDir: "/tmp/r", model: { provider: "p", modelId: "m" } }, { nowMs: 1, draw: () => 0, files: localFiles("/tmp/r") });
  assert.ok("run" in made);
  assert.deepEqual(want(made.run).prompts.map(({ key, text }) => [key, text.includes(FAILED)]), [["builds#0", true], ["looks#0", false], ["plain#0", false]]);
});
