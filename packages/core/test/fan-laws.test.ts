import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, validate } from "../src/index.ts";
import { rng } from "./support/gen.ts";
import { simulate, typedGraph, type MemoryStore } from "./support/simulate.ts";

const outputOf = (nodes: Record<string, JsonObject>, id: string): JsonObject =>
  nodes[id]?.["output"] as JsonObject ?? assert.fail(`no output for ${id}`);
const agentsFor = (items: readonly string[]): Record<string, JsonObject> =>
  Object.fromEntries(items.map((item, index) => [`fan#${String(index)}`, { answer: { said: item } }]));
const fanRun = (name: string, fanout: JsonObject, top: JsonObject, agents: Record<string, JsonObject>) => {
  const { graph, wire } = typedGraph({ name, result: "fan", nodes: [{ id: "fan", type: "agent", fanout: { goal: "do {item}", ...fanout } }], ...top });
  return simulate({ name, graph, wire, trace: {}, script: { concurrency: 8, item_concurrency: 8, agents } }, 1_700_000_000_000);
};

test("an item row holds the author's value with its JSON type, and a when compares that value", () => {
  const items = [3, 1.5, true, null, [1]];
  const { graph, wire } = typedGraph({ name: "item-types", nodes: [
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items, quorum_mode: "all" } },
    { id: "three", type: "agent", goal: "it is 3", after: ["fan"], when: "out.fan.all_results.0.item == 3" },
  ], result: "three" });
  const agents: Record<string, JsonObject> = {
    ...Object.fromEntries(items.map((_item, index) => [`fan#${String(index)}`, { answer: { ok: true } }])),
    three: { answer: { ok: 1 } },
  };
  const { trace } = simulate({ name: "item-types", graph, wire, trace: {}, script: { concurrency: 8, item_concurrency: 8, agents } });
  const nodes = trace["nodes"] as Record<string, JsonObject>;
  const rows = outputOf(nodes, "fan")["all_results"] as JsonObject[];
  assert.deepEqual(rows.map((row) => row["item"]), items);
  assert.equal(nodes["three"]?.["status"], "done", "the condition on the typed item holds");
});

const CANCELLED = "stopped before launch";
const FIVE = ["a", "b", "c", "d", "e"];
const shape = (rows: readonly JsonObject[]) => rows.map((row) => [row["item"], row["status"] === "done" ? "done" : row["error_class"]]);

test("a wave of three or more with no policy races at the majority and cancels its tail un-started", () => {
  const { records } = fanRun("race", { items: FIVE }, { item_concurrency: 1 }, agentsFor(FIVE));
  const fan = records.get("fan" as never);
  const output = fan?.output as JsonObject;
  assert.deepEqual(shape(output["all_results"] as JsonObject[]),
    [["a", "done"], ["b", "done"], ["c", "done"], ["d", "cancelled"], ["e", "cancelled"]], "three of five is the bar");
  assert.deepEqual((output["all_results"] as JsonObject[])[3]?.["error"], CANCELLED);
  assert.deepEqual([output["failed_items"], output["cancelled_items"], fan?.status], [0, 2, "done"]);
});

test("a wave that names quorum_mode all, or has two items, waits for every item", () => {
  const waitAll = fanRun("all", { items: FIVE, quorum_mode: "all" }, { item_concurrency: 1 }, agentsFor(FIVE)).records.get("fan" as never) ?? assert.fail("no record");
  const allOut = waitAll.output as JsonObject;
  assert.deepEqual(shape(allOut["all_results"] as JsonObject[]), FIVE.map((item) => [item, "done"]));
  assert.equal(allOut["cancelled_items"], null);
  const two = fanRun("two", { items: ["a", "b"] }, { item_concurrency: 1 }, agentsFor(["a", "b"])).records.get("fan" as never) ?? assert.fail("no record");
  assert.deepEqual(shape((two.output as JsonObject)["all_results"] as JsonObject[]), [["a", "done"], ["b", "done"]]);
});

test("a dying item does not move the bar, and no lane is killed for a bar already met", () => {
  const six = ["a", "b", "c", "d", "e", "f"];
  const agents = { ...agentsFor(six), "fan#0": { exit: 3, stderr: "boom" } };
  const died = fanRun("die", { items: six }, { item_concurrency: 1 }, agents).records.get("fan" as never) ?? assert.fail("no record");
  const output = died.output as JsonObject;
  const rows = output["all_results"] as JsonObject[];
  assert.equal(rows[0]?.["error_class"] === "cancelled", false, "the dead item spent its lane");
  assert.equal(output["failed_items"], 1);
  assert.ok(rows.filter((row) => row["status"] === "done").length >= 4, "four other items must answer");
  const slow = { ...agentsFor(FIVE), "fan#2": { answer: { said: "c" }, sleep_after: 2 } };
  const ran = fanRun("slow", { items: FIVE }, { item_concurrency: 3 }, slow).records.get("fan" as never) ?? assert.fail("no record");
  assert.deepEqual(shape((ran.output as JsonObject)["all_results"] as JsonObject[]), FIVE.map((item) => [item, "done"]));
});

test("a quorum of one with a long window waits for every item, and is done when one has answered, in whole or in part", () => {
  const ends: Record<string, JsonObject> = { done: { answer: { ok: 1 } }, partial: { answer_json: '{"ok":1}', exit: 1 }, failed: { exit: 1 } };
  const kinds = Object.keys(ends);
  let [done, failed] = [0, 0];
  for (let seed = 0; seed < 300; seed += 1) {
    const r = rng(seed);
    const fates = Array.from({ length: 1 + r.int(6) }, () => seed % 3 === 0 ? "failed" : r.pick(kinds));
    if (seed % 6 === 0) fates[r.int(fates.length)] = "partial";
    const agents = Object.fromEntries(fates.map((fate, index) => [`fan#${String(index)}`, { ...ends[fate], sleep_before: r.int(90) }]));
    const { records } = fanRun("settled", { items: fates, quorum: 1, quorum_drain_s: 86_400 }, { item_concurrency: 1 + r.int(4) }, agents);
    const fan = records.get("fan" as never) ?? assert.fail("no record");
    const rows = (fan.output as JsonObject)["all_results"] as JsonObject[];
    const label = `seed ${String(seed)}: ${fates.join()}`;
    assert.deepEqual(rows.map((row) => row["status"]), fates, label);
    assert.equal(fan.status, fates.every((fate) => fate === "failed") ? "failed" : "done", label);
    if (fan.status === "done") done += 1; else failed += 1;
  }
  assert.ok(done > 50 && failed > 20, `${String(done)} done, ${String(failed)} failed`);
});

const door = (fanout: JsonObject) => {
  const graph: JsonObject = { name: "race", nodes: [{ id: "fan", type: "agent", fanout: { goal: "do {item}", ...fanout } }] };
  return validate(graph, hostEnv());
};
const rowsOf = (result: ReturnType<typeof validate>) =>
  result.ok ? [] : result.errors.map((row) => [row.node, row.field]);
type WarnRow = { readonly node: unknown; readonly field: string; readonly msg: string };
const warnRows = (result: ReturnType<typeof validate>): readonly WarnRow[] =>
  result.ok ? result.warnings.flatMap((w): WarnRow[] => typeof w === "string" ? [] : [w]) : [];

test("validate settles what a racing wave may author beside it", () => {
  assert.deepEqual(rowsOf(door({ items: ["a", "b", "c"], quorum_drain_s: 5 })), [], "a drain window on a racing wave is admitted");
  assert.deepEqual(rowsOf(door({ items: ["a", "b"], quorum_drain_s: 5 })), [["fan", "fanout.quorum_drain_s"]]);
  assert.deepEqual(rowsOf(door({ items: ["a", "b", "c"], quorum_mode: "all", quorum_drain_s: 5 })), [["fan", "fanout.quorum_drain_s"]]);
  assert.deepEqual(rowsOf(door({ items: ["a", "b", "c"], quorum_mode: "all", quorum: 2 })), [["fan", "fanout.quorum_mode"]]);
  assert.equal(door({ items: ["a", "b", "c"], quorum_mode: "any" }).ok, false);
});

test("validate warns of a wave with no policy, and of one that races with a drain window beside it", () => {
  assert.deepEqual(warnRows(door({ items: ["a", "b", "c"] })).map(({ node, field }) => [node, field]), [["fan", "fanout"]]);
  assert.deepEqual(warnRows(door({ items: ["a", "b"] })), []);
  assert.deepEqual(warnRows(door({ items: ["a", "b", "c"], quorum_mode: "all" })), []);
  assert.deepEqual(warnRows(door({ items: ["a", "b", "c"], quorum: 3 })), []);
  assert.deepEqual(warnRows(door({ items: ["a", "b", "c"], quorum: null })).map(({ node, field }) => [node, field]), [["fan", "fanout"]]);
  const drained = warnRows(door({ items: ["a", "b", "c"], quorum_drain_s: 5 }));
  assert.ok(drained.length === 1 && drained[0]?.msg.includes("quorum_drain_s") === true, JSON.stringify(drained));
  assert.ok(drained[0].msg.includes("starts nothing more") === false, "the others still start while the window is open");
  assert.deepEqual([0, 5].map((quorum_drain_s) => warnRows(door({ items: ["a", "b", "c"], quorum: 1, quorum_drain_s })).length), [1, 0], "only what is cut off at the bar is warned of");
  const dynamic = { name: "d", nodes: [{ id: "src", type: "agent", goal: "list" },
    { id: "fan", type: "agent", after: ["src"], fanout: { goal: "do {item}", items_from: "src.items" } }] };
  const dynamicResult = validate(dynamic, hostEnv());
  assert.deepEqual(warnRows(dynamicResult).map(({ node, field }) => [node, field]), [["fan", "fanout"]]);
});

const TAILED = (items: readonly string[], quorum: number): JsonObject => ({
  item_concurrency: items.length,
  result: "tail",
  nodes: [
    { id: "fan", type: "agent", fanout: { goal: "work {item}", items: [...items], quorum } },
    { id: "tail", type: "agent", after: ["fan"], inputs: ["fan.items"], goal: "read the wave" },
  ],
});

function tailed(name: string, graph: JsonObject, agents: Record<string, JsonObject>) {
  const { graph: typed, wire } = typedGraph(graph);
  const prompts: string[] = [];
  const store: MemoryStore = {
    children: [],
    onStart: ({ key, speech }) => {
      if (key.startsWith("tail")) prompts.push(speech.before.at(-1)?.parts.map((part) => part.kind === "text" ? part.text : "").join("") ?? "");
    },
  };
  const { trace, records } = simulate({ name, graph: typed, wire, trace: {}, script: { concurrency: 8, item_concurrency: 8, agents } }, 1_700_000_000_000, store);
  return { records, prompts, nodes: trace["nodes"] as Record<string, JsonObject> };
}

test("the committed record of a done wave holds its rows and two counters, and a later step reads the rows", () => {
  const { records, prompts, nodes } = tailed("done", TAILED(["a", "b"], 2), {
    "fan#0": { answer: { ok: "auth.ts" } }, "fan#1": { answer: { ok: "db.sql" } }, tail: { answer: { read: 2 } },
  });
  const fan = records.get("fan" as never) ?? assert.fail("no record");
  assert.equal(fan.status, "done");
  assert.deepEqual(Object.keys((fan.output as JsonObject) ?? {}).sort(), ["all_results", "cancelled_items", "failed_items"]);
  const prompt = prompts[0] ?? "";
  const at = ["\"ok\": \"auth.ts\"", "\"ok\": \"db.sql\""].map((needle) => prompt.indexOf(needle));
  assert.ok((at[0] ?? -1) >= 0 && (at[1] ?? -1) > (at[0] ?? -1), `the reader is handed the served answers in dispatch order: ${prompt}`);
  assert.equal(nodes["tail"]?.status, "done", "the reader ran on the derived list");
});

test("a wave that misses its bar commits its rows alone and the step behind it never starts", () => {
  const { records, prompts, nodes } = tailed("miss", TAILED(["a", "b", "c"], 3), {
    "fan#0": { answer: { ok: "auth.ts" } }, "fan#1": { answer: { ok: "db.sql" } }, "fan#2": { exit: 3 }, tail: { answer: { read: 0 } },
  });
  const fan = records.get("fan" as never) ?? assert.fail("no record");
  assert.equal(fan.status, "failed");
  assert.deepEqual(Object.keys((fan?.output as JsonObject) ?? {}), ["all_results"]);
  assert.deepEqual(prompts, []);
  assert.equal(nodes["tail"]?.status ?? "pending", "pending");
});
