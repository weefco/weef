import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { amendment, hostEnv, open, want } from "../src/index.ts";

import { NO_FILES } from "./support/simulate.ts";
const NODES: JsonObject[] = Array.from({ length: 30 }, (_, nth) => ({ id: `s${String(nth)}`, type: "agent", goal: "work" }));
const FAN: JsonObject[] = [{ id: "fan", type: "agent", fanout: { goal: "do {item}", items: Array.from({ length: 30 }, (_, nth) => nth.toString()), quorum_mode: "all" } }];

/** How many agents a run starts at first, and what the door says of it, on a machine that allows `most` at once. */
function opened(root: JsonObject, most: number | undefined, nodes = NODES) {
  const base = hostEnv();
  const env = most === undefined ? base : { ...base, caps: { maxConcurrency: most, maxItemConcurrency: most } };
  const made = open({ name: "wide", ...root, nodes }, { env, runDir: "/run", model: { provider: "p", modelId: "m" } },
    { nowMs: 1, draw: () => 0, files: NO_FILES });
  assert.ok("run" in made, JSON.stringify(made));
  return { run: made.run, env, starts: want(made.run).prompts.length, says: made.warnings.map((row) => typeof row === "string" ? row : `${row.field}: ${row.msg}`) };
}
const seen = (...given: Parameters<typeof opened>): readonly [number, readonly string[]] => { const { starts, says } = opened(...given); return [starts, says]; };

test("a run has the agents that its graph asks for, up to what the machine allows, and is told when that is less", () => {
  assert.deepEqual(seen({}, 36), [4, []], "a graph that asks for nothing got wider with the machine");
  assert.deepEqual(seen({ concurrency: 24 }, 36), [24, []]);
  assert.deepEqual(seen({ concurrency: 24 }, 8), [8, ["concurrency: 24 agents at once are asked for, and 8 is the most here"]]);
  assert.deepEqual(seen({ concurrency: 24 }, Infinity), [24, []]);
  assert.deepEqual(seen({}, Infinity), [4, []]);
  assert.deepEqual(seen({}, 2), [2, []], "nobody asked for more than it got");
  assert.deepEqual(seen({ concurrency: 12 }, undefined), [4, ["concurrency: 12 agents at once are asked for, and 4 is the most here"]], "a machine that says nothing of its own");
});

test("a fan-out has the width of its run, unless the graph asks for less", () => {
  assert.deepEqual(seen({}, 36, FAN), [4, []]);
  assert.deepEqual(seen({ concurrency: 24 }, 36, FAN), [24, []]);
  assert.deepEqual(seen({ concurrency: 24, item_concurrency: 6 }, 36, FAN), [6, []]);
  assert.deepEqual(seen({ concurrency: 24, item_concurrency: 24 }, 8, FAN), [8, ["concurrency: 24 agents at once are asked for, and 8 is the most here"]]);
  assert.deepEqual(seen({ item_concurrency: 12 }, 36, FAN), [4, ["item_concurrency: 12 items at once are asked for, and 4 will be: an item counts as an agent, so `concurrency` holds for them too"]]);
});

test("an amendment may make a run wider, and is told of a cut too", () => {
  const { run, env } = opened({}, 8);
  const to = (concurrency: number) => {
    const made = amendment(run, { ...run.launch.graph, concurrency }, { env });
    assert.ok("launch" in made, JSON.stringify(made));
    return [made.launch.widths.concurrency, made.again, made.warnings.length];
  };
  assert.deepEqual([to(8), to(20)], [[8, [], 0], [8, [], 1]]);
});
