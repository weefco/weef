import assert from "node:assert/strict";
import test from "node:test";
import { agent, box } from "./support/box.ts";

test("`retry` of a run that failed by a dead end refuses that nothing failed, and does not answer as if it had", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const file = at.file("dead-end.json", { name: "dead-end", nodes: [
    { id: "a", type: "echo", output: { go: false } },
    agent("b", { after: ["a"], when: "out.a.go == true" }),
    agent("c", { after: ["a"], when: "out.a.go == true" }),
  ] });
  const { run } = await at.ok("run", file);
  const first = await at.weef("wait", run);
  assert.deepEqual([first.code, first.out.status, /dead_end/u.test(String(first.out.why))], [1, "failed", true]);
  const retry = await at.weef("retry", run);
  assert.deepEqual([retry.code, retry.out.refused], [3, "nothing_failed"]);
  const second = await at.weef("wait", run);
  assert.deepEqual([second.code, second.out.status, second.out.why], [1, "failed", first.out.why]);
});
