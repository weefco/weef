import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, localFiles, next, open, trace, want, type Round, type Turn } from "../src/index.ts";

const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "answer", ...more });

type Tape = Readonly<Record<string, { readonly s?: number; readonly tokens?: number; readonly dies?: true }>>;

/** A child is on the tape by its key or by its node; one that is not answers at once, for nothing. */
function ended(graph: JsonObject, tape: Tape) {
  const runDir = mkdtempSync(join(tmpdir(), "weef-capped-"));
  let nowMs = 0;
  const host = () => ({ nowMs, draw: () => 0, files: localFiles(runDir) });
  const door = open({ name: "capped", budget: { tokens: 500 }, ...graph }, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, host());
  assert.ok("run" in door, "the door refused the graph");
  let { run } = door;
  const sent = new Map<string, { readonly key: string; readonly round: Extract<Round, { readonly state: "ended" }> }>();
  for (let wake = 0; wake < 50 && want(run).result === undefined; wake += 1) {
    for (const { id, key, text } of want(run).prompts) {
      if (sent.has(id)) continue;
      const { s = 0, tokens = 0, dies = false } = tape[key] ?? tape[key.split("#")[0] ?? ""] ?? {};
      const turns: readonly Turn[] = [
        { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 },
        { role: "assistant", parts: dies ? [] : [{ kind: "text", text: "```json\n{\"ok\": 1}\n```" }], answered: true, inputTokens: tokens },
      ];
      sent.set(id, { key, round: { state: "ended", turns, endedAtMs: nowMs + s * 1000, ...(dies ? { death: { kind: "turn-limit", turns: 1 } } : {}) } });
    }
    const wanted = want(run);
    nowMs = Math.max(nowMs, Math.min(wanted.wakeAtMs ?? Infinity, ...wanted.prompts.flatMap(({ id }) => sent.get(id)?.round.endedAtMs ?? [])));
    run = next(run, { rounds: Object.fromEntries([...sent].map(([id, { round }]) => [id, round.endedAtMs <= nowMs ? round : { state: "running", turns: round.turns.slice(0, 1) }])) }, host());
  }
  const { result, records, files } = want(run);
  const shown = trace(run);
  return {
    engine: result?.verdict, verdict: shown?.["verdict"], exit: shown?.["runner_exit"], nodes: shown?.["nodes"] as JsonObject,
    records: records as unknown as Readonly<Record<string, JsonObject>>, started: [...sent.values()].map(({ key }) => key),
    ledger: JSON.parse(files.find(({ path }) => path === "budget_ledger.json")?.text ?? "{}") as JsonObject,
  };
}
const COSTLY: Tape = { costly: { tokens: 900 } };
const statusOf = (nodes: JsonObject, id: string) => (nodes[id] as JsonObject)["status"];

const CLOSES: readonly (readonly [string, JsonObject, readonly string[]])[] = [
  ["a failed agent beside the refused step", { nodes: [agent("costly"), agent("dies"), agent("next", { after: ["costly"] })] }, ["dies"]],
  ["a refused step whose failure aborts", { nodes: [agent("costly"), agent("next", { after: ["costly"], on_fail: "abort" })] }, []],
  ["a skipped step that owes a reason", { nodes: [agent("costly"), agent("skipped", { after: ["costly"], when: "out.costly.ok == 2" }),
    { id: "tail", type: "echo", output: 1, after: ["costly"] }, { id: "both", type: "join", keys: { ok: "costly.ok" }, after: ["skipped", "tail"] }, agent("next", { after: ["both"] })] }, []],
];
for (const [title, graph, dies] of CLOSES) {
  test(`partial: ${title}`, () => {
    const { engine, verdict, exit, nodes } = ended(graph, { ...COSTLY, ...Object.fromEntries(dies.map((id) => [id, { dies: true }])) });
    for (const id of dies) assert.equal(statusOf(nodes, id), "failed");
    assert.deepEqual({ engine, verdict, exit }, { engine: "partial", verdict: "partial", exit: "budget_exhausted" });
  });
}

for (const [verdict, exit, tape] of [["failed", "blocked by failed costly", { costly: { tokens: 900, dies: true } }], ["done", "done", COSTLY]] as const) {
  test(`a run that is ${verdict} stays so when the cap refuses only its exit step`, () => {
    const { nodes, started, ...end } = ended({ on_exit: "post", nodes: [agent("costly"), agent("post")] }, tape);
    assert.deepEqual([started, statusOf(nodes, "post")], [["costly#0"], "failed"]);
    assert.deepEqual([end.engine, end.verdict, end.exit], [verdict, verdict, exit]);
  });
}

test("the consolidate step of a refused fan-out never started, and is not called failed", () => {
  const { nodes } = ended({ nodes: [agent("costly"), { id: "fan", type: "agent", goal: "do {item}", after: ["costly"], fanout: { items: ["p", "q"] } },
    agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } })] }, COSTLY);
  assert.deepEqual([statusOf(nodes, "fan"), statusOf(nodes, "tally")], ["failed", "pending"]);
});

test("a step behind the refused one never started, and is not called failed", () => {
  const { nodes } = ended({ nodes: [agent("costly"), agent("next", { after: ["costly"] }), { id: "both", type: "join", keys: { ok: "costly.ok" }, after: ["costly", "next"] }] }, COSTLY);
  assert.deepEqual([statusOf(nodes, "next"), statusOf(nodes, "both")], ["failed", "pending"]);
});

const fan = (items: string[], more: JsonObject = {}): JsonObject =>
  ({ id: "fan", type: "agent", goal: "do {item}", fanout: { items, quorum_mode: "all" }, ...more });
const rowsOf = (record: JsonObject | undefined) => ((record?.["output"] as JsonObject | undefined)?.["all_results"] as readonly JsonObject[] | undefined ?? [])
  .map((row) => row["error_class"] ?? row["status"]);
const REFUSED = "budget_exhausted";

test("a fan-out that spends the budget keeps its answers and starts no more items", () => {
  const { records, started, verdict, nodes, ledger } = ended(
    { budget: { tokens: 1000 }, item_concurrency: 2, nodes: [fan(["a", "b", "c", "d", "e"]), agent("next", { after: ["fan"] })] }, { fan: { s: 1, tokens: 400 } });
  assert.deepEqual(started, ["fan#0", "fan#1"]);
  assert.deepEqual(rowsOf(records["fan"]), ["done", "done", REFUSED, REFUSED, REFUSED]);
  assert.deepEqual([verdict, statusOf(nodes, "next"), records["fan"]?.["status"], records["fan"]?.["spend"], records["fan"]?.["attempts"]], ["partial", "pending", "partial", 800, 2]);
  assert.equal(records["fan"]?.["error"], "budget_exhausted: 3/5 items refused at the RunBudget cap; harvested 2");
  assert.deepEqual(ledger, { cause: REFUSED, refusals: [{ step: "fan", scope: "run", cap: 1000, spent: 800, est: 400 }], never_launched: ["next"] });
});

test("a fan-out that is open when another step spends the budget lands what runs", () => {
  const { records, started, verdict } = ended({ concurrency: 3, item_concurrency: 2, nodes: [agent("costly"), fan(["a", "b", "c", "d"])] },
    { costly: { s: 2, tokens: 900 }, "fan#0": { s: 1 }, "fan#1": { s: 5 }, "fan#2": { s: 3 } });
  assert.deepEqual(started, ["costly#0", "fan#0", "fan#1", "fan#2"]);
  assert.deepEqual([verdict, records["fan"]?.["status"], rowsOf(records["fan"])], ["partial", "partial", ["done", "done", "done", REFUSED]]);
});

test("a fan-out whose items have all started closes on its answers, whatever another step spends", () => {
  const { records, verdict } = ended({ nodes: [agent("costly"), fan(["a", "b"])] }, { costly: { s: 1, tokens: 900 }, fan: { s: 2 } });
  assert.deepEqual([verdict, records["fan"]?.["status"], rowsOf(records["fan"])], ["done", "done", ["done", "done"]]);
});

test("an item that metered nothing is not in the mean a closed fan-out leaves", () => {
  const { records, started, verdict } = ended({ budget: { tokens: 1000 }, nodes: [fan(["a", "b"]), agent("next", { after: ["fan"] })] }, { "fan#0": { tokens: 600 } });
  assert.deepEqual([records["fan"]?.["spend"], records["fan"]?.["attempts"]], [600, 1]);
  assert.deepEqual([verdict, started.includes("next#0")], ["partial", false]);
});

test("a refusal stands when a running item then brings the mean down", () => {
  const { records, started } = ended({ budget: { tokens: 1000 }, item_concurrency: 2, nodes: [fan(["a", "b", "c"])] }, { "fan#0": { s: 1, tokens: 600 }, "fan#1": { s: 2, tokens: 10 } });
  assert.deepEqual([started, rowsOf(records["fan"])], [["fan#0", "fan#1"], ["done", "done", REFUSED]]);
});

test("a cap on the fan-out itself counts its items and leaves the rest of the run alone until it refuses one", () => {
  const { records, started, ledger } = ended({ budget: { tokens: 9000 }, item_concurrency: 1, nodes: [fan(["a", "b", "c"], { budget: { tokens: 500 } }), agent("free")] },
    { fan: { s: 1, tokens: 400 }, free: { s: 3, tokens: 1 } });
  assert.deepEqual([started, rowsOf(records["fan"]), statusOf(records as JsonObject, "free")], [["fan#0", "free#0"], ["done", REFUSED, REFUSED], "done"]);
  assert.deepEqual(ledger["refusals"], [{ step: "fan", scope: "node", cap: 500, spent: 400, est: 400 }]);
});

test("a step that is ready in the wake that refuses the items does not start", () => {
  const items = fan(["a", "b"], { budget: { tokens: 500 } });
  const [first, behind] = [agent("first"), agent("behind", { after: ["first"] })];
  for (const order of [[first, behind, items], [items, first, behind]]) {
    const { started, verdict } = ended({ budget: { tokens: 9000 }, item_concurrency: 1, nodes: order }, { fan: { s: 1, tokens: 400 }, first: { s: 1 } });
    assert.deepEqual([[...started].sort(), verdict], [["fan#0", "first#0"], "partial"]);
  }
});

test("a refused fan-out without an answer is failed, of the cap", () => {
  const { records, verdict } = ended({ item_concurrency: 1, nodes: [fan(["a", "b", "c"], { on_fail: "skip" })] }, { fan: { tokens: 900, dies: true } });
  assert.deepEqual([verdict, records["fan"]?.["status"], records["fan"]?.["error"]],
    ["partial", "failed", "budget_exhausted: all 2 items refused pre-dispatch at the RunBudget cap (zero harvest)"]);
});

const COSTS: readonly (readonly [string, JsonObject, Tape])[] = [
  ["the items of a fan-out", { nodes: [fan(["a", "b"]), agent("next", { after: ["fan"] })] }, { fan: { tokens: 900 } }],
  ["the batches of a consolidate step", { nodes: [fan(["a", "b"]), agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }), agent("next", { after: ["tally"] })] }, { tally: { tokens: 900 } }],
  ["a step whose declared file is missing", { nodes: [agent("bad", { effects: [{ file: "never.md" }] }), agent("other"), agent("next", { after: ["other"] })] }, { bad: { tokens: 900 }, other: { s: 1 } }],
  ["a fan-out whose declared file is missing", { nodes: [fan(["a", "b"], { effects: [{ file: "never.md" }] }), agent("other"), agent("next", { after: ["other"] })] }, { fan: { tokens: 900 }, other: { s: 1 } }],
  ["a failure that was caught", { nodes: [agent("bad", { on_fail: "next" }), agent("next", { after: ["bad"] })] }, { bad: { tokens: 900, dies: true } }],
];
for (const [title, graph, tape] of COSTS) {
  test(`a cap counts ${title}`, () => {
    const { records, started, verdict } = ended(graph, tape);
    assert.deepEqual([verdict, records["next"]?.["errorClass"], started.includes("next#0")], ["partial", REFUSED, false]);
  });
}

test("a run that meters nothing stores what it stored", () => {
  const { records } = ended({ nodes: [fan(["a", "b"]), agent("bad", { on_fail: "skip" })] }, { bad: { dies: true } });
  for (const id of ["fan", "bad"]) assert.deepEqual(Object.keys(records[id] ?? {}).filter((key) => key === "spend" || key === "attempts"), []);
});
