import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import type { Settled } from "../src/engine/state.ts";
import { RunHost } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

const FILE = { effects: [{ file: "x.md" }] };
const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "do", ...more });
const fan = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "do {item}", fanout: { items: ["a"] }, ...more });
const spent = (spend: number): Settled => ({ status: "done", output: { ok: 1 }, spend });

async function afterOneWave(nodes: readonly JsonObject[], ends: Readonly<Record<string, Settled>>) {
  const run = new RunHost({ ...typedGraph({ name: "files-beside-cap", budget: { tokens: 100 }, nodes: [...nodes] }), width: { nodes: 6, items: 2 } });
  run.files.set("x.md", "a page");
  await run.wake(false);
  for (const [key, settled] of Object.entries(ends)) run.end(key, settled);
  await run.wake(false);
  return Object.fromEntries(Object.entries(run.checkpoint.records).map(([id, record]) => [id, record?.status]));
}

for (const files of [{}, FILE]) {
  const which = files === FILE ? "that declares a file" : "that declares none";

  test(`the cap counts a fan ${which} in the wake that closes it beside another`, async () => {
    const nodes = [fan("dear", files), fan("cheap"), agent("next", { after: ["cheap"] })];
    assert.deepEqual(await afterOneWave(nodes, { "dear#0": spent(200), "cheap#0": spent(1) }), { dear: "done", cheap: "done", next: "failed" });
  });

  test(`a step ${which} and is passed over lands beside one the cap refuses`, async () => {
    const nodes = [agent("seed"), agent("refused", { after: ["seed"] }), agent("passed", { after: ["seed"], when: "out.seed.ok == 2", on_skip: "pass", ...files })];
    assert.deepEqual(await afterOneWave(nodes, { "seed#0": spent(200) }), { seed: "done", refused: "failed", passed: "done" });
  });
}
