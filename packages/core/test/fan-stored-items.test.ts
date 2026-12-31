import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { drive, hostEnv, localFiles, open, trace, want, type Prompt, type Run, type Turn } from "../src/index.ts";
import type { JsonObject } from "../src/grammar/types.ts";

test("a half-done fan keeps the text items its store holds", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "weef-stored-items-"));
  const door = open({
    name: "stored-items", item_concurrency: 1,
    nodes: [{ id: "fan", type: "agent", fanout: { goal: "do {item}", items: [3, true], quorum_mode: "all" } }], result: "fan",
  }, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, { nowMs: Date.now(), draw: Math.random, files: localFiles(runDir) });
  assert.ok("run" in door, "the door refused the graph");
  assert.equal(want(door.run).prompts.length, 1, "one item runs and one waits");
  const typed = JSON.stringify(door.run);
  const text = typed.replace(/("fanPlan":\{[^}]*"items":)\[3,true\]/u, '$1["3","true"]');
  assert.notEqual(text, typed, "the store holds no item list to age");

  let stored = JSON.parse(text) as Run;
  const said = ({ text: asked }: Prompt): readonly Turn[] => [
    { role: "user", parts: [{ kind: "text", text: asked }], answered: true, inputTokens: 0 },
    { role: "assistant", parts: [{ kind: "text", text: "```json\n{\"ok\": true}\n```" }], answered: true, inputTokens: 0 },
  ];
  await drive({
    load: () => undefined,
    save: (run) => { stored = run; },
    send: (prompt) => ({ said: () => said(prompt), ended: Promise.resolve({ turns: said(prompt), endedAtMs: Date.now() }), end: () => {} }),
    probe: () => assert.fail("no gate asks for a check"),
  }, () => stored);
  const nodes = trace(stored)?.["nodes"] as Record<string, { output: { all_results: JsonObject[] } }>;
  assert.deepEqual(nodes["fan"]?.output.all_results.map((row) => [row["item"], row["status"]]), [["3", "done"], ["true", "done"]]);
});
