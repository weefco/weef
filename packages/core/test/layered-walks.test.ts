// The cost is the CPU time this process spent, so a machine busy with other work does not count against it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { materialize } from "../src/launch.ts";
import { simulate, typedGraph } from "./support/simulate.ts";

const LANES = [0, 1, 2, 3];
const layer = (at: number): string[] => LANES.map((lane) => `l${String(at)}_${String(lane)}`);

function layers(count: number, node: (before: readonly string[]) => JsonObject): JsonObject[] {
  return Array.from({ length: count }, (_, at) => layer(at).map((id) => ({ id, ...node(at === 0 ? [] : layer(at - 1)) }))).flat();
}

function assertVisitsOnce(what: string, run: (count: number) => void): void {
  const costOf = (count: number): number => {
    run(count);
    const before = process.cpuUsage();
    run(count);
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1000;
  };
  const small = costOf(6);
  const large = costOf(12);
  assert.ok(large < small * 8 + 200, `${what}: ${small.toFixed(0)} ms of CPU for 6 layers and ${large.toFixed(0)} ms for 12`);
}

test("a run-context seed finds its first-wave agent behind layers of echoes", () => {
  const env = corpusEnv();
  assertVisitsOnce("the launch", (count) => {
    const nodes = [
      ...layers(count, (before) => ({ type: "echo", output: 1, after: [...before] })),
      { id: "first", type: "agent", goal: "g", after: layer(count - 1) },
      { id: "second", type: "agent", goal: "g", after: ["first"] },
    ];
    const launched = materialize({ name: "layers", nodes }, { runContext: "SEED" }, env);
    assert.ok(launched.ok);
    const seeded = (launched.graph["nodes"] as JsonObject[]).filter((node) => node["context"] === "SEED");
    assert.deepEqual(seeded.map((node) => node["id"]), ["first"]);
  });
});

test("an agent whose order_only layers can never run starts at once", () => {
  assertVisitsOnce("the run", (count) => {
    const nodes = [
      { id: "dead", type: "agent", goal: "g" },
      ...layers(count, (before) => ({ type: "agent", goal: "g", after: ["dead", ...before], order_only: [...before] })),
      { id: "free", type: "agent", goal: "g", after: layer(count - 1), order_only: layer(count - 1) },
    ];
    const { graph, wire } = typedGraph({ name: "layers", nodes });
    const script = { agents: { dead: { exit: 1 }, free: { answer: { ok: true } } } };
    const { trace } = simulate({ name: "layers", graph, wire, script, trace: {} });
    assert.equal(((trace["nodes"] as JsonObject)["free"] as JsonObject)["status"], "done");
  });
});
