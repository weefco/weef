import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { drive, hostEnv, open, spoke, view, type Run, type RoundEnd, type StepView, type Turn } from "../src/index.ts";

import { NO_FILES } from "./support/simulate.ts";
async function driven(limits: JsonObject, { lastsMs, perCall }: { readonly lastsMs: number; readonly perCall: number }) {
  const runDir = mkdtempSync(join(tmpdir(), "weef-ceilings-"));
  const graph = { name: "ceilings", nodes: [{ id: "a", type: "agent", goal: "do a", retry: { transient: 0, bounded: 0 }, ...limits }] };
  let saved: Run | undefined;
  let saves = 0;
  let endedEarly = false;
  await drive({
    load: () => undefined, save: (run) => { saved = run; saves += 1; }, probe: () => assert.fail("no gate"),
    send: ({ text }) => {
      const from = Date.now();
      const said = (): Turn[] => [
        { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 },
        ...Array.from({ length: Math.floor((Date.now() - from) / 100) }, (): Turn => ({ role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: perCall })),
      ];
      let over = (_end: RoundEnd): void => {};
      const ended = new Promise<RoundEnd>((resolve) => { over = resolve; });
      const timer = setTimeout(() => { over({ turns: [...said(), ...spoke("done")], endedAtMs: Date.now() }); }, lastsMs);
      return { said, ended, end: () => { endedEarly = true; clearTimeout(timer); } };
    },
  }, () => {
    const door = open(graph, { env: hostEnv(), model: { provider: "test", modelId: "test" }, runDir }, { nowMs: Date.now(), draw: () => 0, files: NO_FILES });
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    return door.run;
  });
  assert.ok(saved !== undefined);
  return { step: view(saved).steps[0] as StepView, saves, endedEarly };
}

for (const [limit, says] of [[{ max_input_tokens: 500 }, "max_input_tokens=500"], [{ max_api_calls: 5 }, "max_api_calls=5"]] as const) {
  test(`a round is ended while it runs once it is over its step's ${Object.keys(limit)[0] ?? ""}`, async () => {
    const { step, endedEarly } = await driven(limit, { lastsMs: 20_000, perCall: 100 });
    assert.ok(step.state === "failed" && step.errorClass === "ceiling_exceeded" && endedEarly, JSON.stringify(step));
    assert.ok(step.error?.includes(says), step.error);
    // The driver looks again every second; a round left to its own end runs 20 s, so 8 s is far from either.
    assert.ok((step.endedAtMs ?? 0) - (step.startedAtMs ?? 0) < 8000, "it went on for long after that");
  });
}

test("a round that stays under its ceilings goes on to its end, and the looks at it store nothing", async () => {
  const { step, saves, endedEarly } = await driven({ max_input_tokens: 5000, max_api_calls: 500 }, { lastsMs: 2500, perCall: 100 });
  assert.deepEqual([step.state, endedEarly, saves], ["done", false, 2], JSON.stringify(step));
});
