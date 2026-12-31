// The skill that teaches an agent to write a graph: the door takes every graph in it, and has nothing to warn of.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { hostEnv, localFiles, open } from "../src/index.ts";

const SKILL = join(import.meta.dirname, "..", "skills", "weef-graphs");

for (const file of ["SKILL.md", "references/keys.md"]) test(`every graph in ${file} starts`, () => {
  const graphs = [...readFileSync(join(SKILL, file), "utf8").matchAll(/```json\n([\s\S]*?)\n```/gu)].map(([, body = ""]) => JSON.parse(body) as { readonly name: string; readonly params?: object });
  assert.ok(graphs.length > 0);
  for (const graph of graphs) {
    const made = open(graph, { env: hostEnv(), runDir: "/nowhere", model: { provider: "p", modelId: "m" }, ...(graph.params === undefined ? {} : { args: { runContext: { TOPIC: "rain" } } }) },
      { nowMs: 0, draw: () => 0, files: localFiles("/nowhere") });
    assert.deepEqual("refused" in made ? made.refused.errors : made.warnings, [], graph.name);
  }
});
