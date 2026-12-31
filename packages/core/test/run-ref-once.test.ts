// The door fills in `{run.KEY}` once, and nothing after it does.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { drive, localFiles, open, type Prompt, type Run, type Turn } from "../src/index.ts";

/** The first line of each prompt a run sends, in order. */
async function goals(graph: JsonObject, runContext: JsonObject): Promise<readonly string[]> {
  const runDir = mkdtempSync(join(tmpdir(), "weef-once-"));
  const opened = open(graph, { env: corpusEnv({ pathDirs: [] }), runDir, model: { provider: "p", modelId: "m" }, args: { runContext } },
    { nowMs: Date.now(), draw: () => 0, files: localFiles(runDir) });
  assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
  const sent: string[] = [];
  let saved: Run | undefined;
  await drive({
    load: () => saved,
    save: (run) => { saved = run; },
    send: ({ text }: Prompt) => {
      sent.push(text.split("\n")[0] ?? "");
      const said: readonly Turn[] = [
        { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 },
        { role: "assistant", parts: [{ kind: "text", text: "```json\n{\"list\": [\"do {run.B}\"]}\n```" }], answered: true, inputTokens: 0 },
      ];
      return { said: () => said, ended: Promise.resolve({ turns: said, endedAtMs: Date.now() }), end: () => {} };
    },
    rejoin: () => ({}),
    probe: () => assert.fail("no gate asks for a check"),
  }, () => opened.run);
  return sent;
}

const PIN = { kind: "pin" };
for (const [name, contract] of Object.entries({ params: { params: { A: PIN, B: PIN } }, run_context: { run_context: { required: ["A", "B"] } } })) {
  test(`a value bound under ${name} that spells {run.B} is not filled in again`, async () => {
    const graph = { name: "g", ...contract, nodes: [{ id: "s", type: "agent", goal: "x {run.A} y {run.B}" }] };
    assert.deepEqual(await goals(graph, { A: "keep {run.B}", B: "bee" }), ["x keep {run.B} y bee"]);
  });
}

test("a fan-out over a model's answer does not fill in what the answer spells", async () => {
  const graph = {
    name: "g", params: { B: PIN },
    nodes: [{ id: "a", type: "agent", goal: "list for {run.B}" }, { id: "f", type: "agent", after: ["a"], fanout: { goal: "now {item}", items_from: "a.list" } }],
  };
  assert.deepEqual(await goals(graph, { B: "bee" }), ["list for bee", "now do {run.B}"]);
});
