// A `{run.KEY}` counts as a reference only in operative text: what the door renders or exec's, or the part of a `by` patch that
// lands there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { materialize, type LaunchArgs } from "../src/launch.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { JsonObject } from "../src/grammar/types.ts";

const env = corpusEnv({ pathDirs: ["/usr/bin", "/bin"] });

const PIN = { kind: "pin" };
const TUNE = { kind: "tune", domain: ["x", "y"], default: "x" };
const DESC = { type: "object", description: "work on {run.repo}" };

/** A one-agent graph whose chosen patch replaces the node's whole output schema. */
function schemaSeam(goal: string): JsonObject {
  return {
    name: "bypatch",
    result: "a",
    params: { repo: PIN, flavour: TUNE },
    nodes: [{ id: "a", type: "agent", goal, schema: { type: "object" },
      by: { flavour: { x: { schema: DESC }, y: { schema: { type: "object" } } } } }],
  } as unknown as JsonObject;
}

const firstNode = (graph: JsonObject): JsonObject => (graph["nodes"] as JsonObject[])[0] as JsonObject;

/** A refusal as the parity contract names it: its class, plus its deduplicated row pairs. */
function refusal(launched: ReturnType<typeof materialize>): { errorType: string; pairs: string[] } {
  assert.ok(!launched.ok, "expected a refusal; the door accepted the graph");
  const pairs = launched.errors.map((r) => `${r.node === null ? "graph" : String(r.node)}\u0000${r.field}`);
  return { errorType: launched.errorType, pairs: [...new Set(pairs)].sort() };
}

const DEAD = "declared slot(s) ['repo'] never referenced as {run.KEY} in operative text";
const ARM: LaunchArgs = { runContext: { flavour: "x" } };
const BOUND: LaunchArgs = { runContext: { flavour: "x", repo: "weef/core" } };

test("a {run.KEY} a by-patch puts in a schema description is refused as the dead slot it is", () => {
  const launched = materialize(schemaSeam("base goal"), ARM, env);
  assert.deepEqual(refusal(launched), { errorType: "graph_invalid", pairs: ["graph\u0000params"] });
  assert.ok(launched.ok === false && launched.error.includes(DEAD), launched.ok ? "accepted" : launched.error);
});

test("the same patch is refused with the key supplied too: the refusal is about the graph", () => {
  assert.deepEqual(refusal(materialize(schemaSeam("base goal"), BOUND, env)),
    { errorType: "graph_invalid", pairs: ["graph\u0000params"] });
});

test("a patch that also carries an operative ref binds, renders, and leaves the inert leaf as data", () => {
  const launched = materialize(schemaSeam("base {run.repo}"), BOUND, env);
  assert.ok(launched.ok, `refused: ${launched.ok ? "?" : launched.error}`);
  const node = firstNode(launched.graph);
  assert.equal(node["goal"], "base weef/core");
  assert.deepEqual(node["schema"], DESC);
  assert.equal(JSON.stringify(launched.bindings), '{"flavour":"x","repo":"weef/core"}');
});

test("an operative ref elsewhere in the graph still demands its pin", () => {
  const launched = materialize(schemaSeam("base {run.repo}"), ARM, env);
  assert.deepEqual(refusal(launched), { errorType: "params_contract", pairs: ["repo\u0000params"] });
  assert.ok(!launched.ok && launched.error.includes("required pin is unbound"), launched.ok ? "accepted" : launched.error);
});

test("a patched echo output is operative text, so its pin stays required", () => {
  const seam = { flavour: { x: { output: "text {run.repo}" }, y: { output: { n: 2 } } } };
  const graph = { name: "echo", result: "e", params: { repo: PIN, flavour: TUNE },
    nodes: [{ id: "e", type: "echo", output: { n: 1 }, by: seam }] } as unknown as JsonObject;
  assert.deepEqual(refusal(materialize(graph, ARM, env)),
    { errorType: "params_contract", pairs: ["repo\u0000params"] });
  const bound = materialize(graph, BOUND, env);
  assert.ok(bound.ok, `refused: ${bound.ok ? "?" : bound.error}`);
  assert.deepEqual(firstNode(bound.graph)["output"], "text {run.repo}");
});

test("a patched gate option is operative text, so its pin stays required", () => {
  const graph = { name: "gate", result: "a", params: { repo: PIN, flavour: TUNE }, nodes: [
    { id: "a", type: "agent", goal: "g" },
    { id: "g", type: "gate", after: ["a"], question: "q", options: ["yes", "no"],
      by: { flavour: { x: { options: ["yes {run.repo}", "no"] }, y: { options: ["no"] } } } },
  ] } as unknown as JsonObject;
  assert.deepEqual(refusal(materialize(graph, ARM, env)),
    { errorType: "params_contract", pairs: ["repo\u0000params"] });
});

test("a patched argv element is operative text the render never reaches: still unbound_run_ref", () => {
  const graph = { name: "bypatch", result: "a", params: { repo: PIN, flavour: TUNE }, nodes: [
    { id: "a", type: "agent", goal: "base goal", schema: { type: "object" } },
    // The probe is the gate, so there is no `question`.
    { id: "g", type: "gate", after: ["a"], wait: { until_argv: ["test", "bound"] }, by: { flavour: {
      x: { wait: { until_argv: ["test", "{run.repo}"] } },
      y: { wait: { until_argv: ["test", "bound"] } } } } },
  ] } as unknown as JsonObject;
  const launched = materialize(graph, BOUND, env);
  assert.deepEqual(refusal(launched), { errorType: "unbound_run_ref", pairs: ["g\u0000wait.until_argv"] });
});

test("the identical leaf unpatched was already refused: a patch is not a licence for inert text", () => {
  const graph = { name: "plain", result: "a", params: { repo: PIN },
    nodes: [{ id: "a", type: "agent", goal: "base goal", schema: DESC }] } as unknown as JsonObject;
  const launched = materialize(graph, {}, env);
  assert.deepEqual(refusal(launched), { errorType: "graph_invalid", pairs: ["graph\u0000params"] });
  assert.ok(!launched.ok && launched.error.includes(DEAD), launched.ok ? "accepted" : launched.error);
});

test("a `by` value that has no case picks no patch, also when every JavaScript object answers for its name", () => {
  const graph = { name: "bypatch", params: { size: { kind: "tune", default: "small", domain: ["small", "constructor"] } },
    nodes: [{ id: "a", type: "agent", goal: "own", by: { size: { small: { goal: "SMALL" } } } }] } as unknown as JsonObject;
  for (const [size, goal] of [["small", "SMALL"], ["constructor", "own"]] as const) {
    const launched = materialize(graph, { runContext: { size } }, env);
    assert.equal(launched.ok && firstNode(launched.graph)["goal"], goal);
  }
});
