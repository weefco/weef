import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, from } from "./support/box.ts";

test("swarm-map-reduce keeps a successful worker's answer when a sibling worker fails", async () => {
  const at = box({
    "frame#0": { says: { done_predicate: "the predicate holds", shape: "partition", selection_rule: "n/a", items: [
      { name: "s1", brief: "x".repeat(100) }, { name: "s2", brief: "y".repeat(100) },
    ] } },
    "workers#0": { refused: "error code: 400 - no" },
    "workers#1": { says: { item: "s2", status: "PASS", evidence: ["EVIDENCE_S2_MARKER"] }, calls: 2, paceMs: 150 },
    "aggregate#0": { says: { dispatched: 2, committed: 1, gaps: [{ item: "s1", reason: "failed" }], coverage_complete: false, issue_lines: [], verdict: "incomplete", recovery: "respawn s1" } },
    "report#0": { says: { headline: "headline here", table: [], issues: [], gaps: [{ item: "s1", reason: "failed" }], verdict: "incomplete", report_path: "/tmp/r.md" } },
  });
  const run = await from(at, "swarm-map-reduce", { brief: "goal", shape: "partition", rule: "not provided", grounding: "not provided" });
  await at.ok("wait", run);
  const nodes = join(at.home, "runs", run, "run", "nodes");
  const sibling = existsSync(join(nodes, "workers.1.json")) ? readFileSync(join(nodes, "workers.1.json"), "utf8") : "";
  const aggregate = at.calls().find((call) => call.key.startsWith("aggregate#"))?.prompt ?? "";
  assert.deepEqual([sibling.includes("EVIDENCE_S2_MARKER"), aggregate.includes("EVIDENCE_S2_MARKER")], [true, true],
    `a failed worker took its sibling's committed answer away: ${readdirSync(nodes).join(", ")}`);
});

test("a step behind a caught fan-out is told it failed, and the fan-out's rows stay whole", async () => {
  const at = box({
    "seed#0": { says: { go: true } },
    "fan#0": { refused: "error code: 400 - no" },
    "fan#1": { refused: "error code: 400 - no" },
    "reader#0": { says: { ok: true } },
  });
  const run = await at.start([
    agent("seed"),
    { id: "fan", type: "agent", goal: "do {item}", on_fail: "skip", after: ["seed"], fanout: { goal: "do {item}", items: ["a", "b"], quorum_mode: "all" } },
    agent("reader", { after: ["seed", "fan"] }),
  ]);
  await at.ok("wait", run);
  const nodes = join(at.home, "runs", run, "run", "nodes");
  const prompt = at.calls().find((call) => call.key.startsWith("reader#"))?.prompt ?? "";
  const block = prompt.slice(prompt.indexOf("fan (skipped: on_fail)"));
  assert.deepEqual(
    [block.includes('"skipped": "on_fail"'), block.includes('"failed_items"') || block.includes('"all_results"'), readdirSync(nodes).sort()],
    [true, true, ["fan.0.json", "fan.1.json", "fan.json", "reader.json", "seed.json"]],
    prompt.slice(prompt.indexOf("## Inputs"), prompt.indexOf("## Inputs") + 400),
  );
});

test("`<fan>.items` behind a caught fan-out holds none of its rows", async () => {
  const at = box({
    "seed#0": { says: { go: true } },
    "fan#0": { says: { ok: 1 } },
    "fan#1": { refused: "error code: 400 - no" },
    "reader#0": { says: { seen: true } },
  });
  const run = await at.start([
    agent("seed"),
    { id: "fan", type: "agent", goal: "do {item}", on_fail: "skip", after: ["seed"], fanout: { goal: "do {item}", items: ["a", "b"], quorum_mode: "all" } },
    agent("reader", { after: ["seed", "fan"], when: "out.fan.items.0.ok == 1" }),
  ]);
  await at.ok("wait", run);
  const nodes = join(at.home, "runs", run, "run", "nodes");
  const fan = JSON.parse(readFileSync(join(nodes, "fan.json"), "utf8"));
  assert.deepEqual(
    [JSON.parse(readFileSync(join(nodes, "reader.json"), "utf8")).status, fan.status, fan.output.all_results.map((row: { status: string }) => row.status)],
    ["skipped", "skipped", ["done", "failed"]],
    readdirSync(nodes).join(", "),
  );
});
