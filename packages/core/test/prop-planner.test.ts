import test from "node:test";
import assert from "node:assert/strict";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { gauntletCase, rng, shrinkDoc, type Rng } from "./support/gen.ts";
import { simulate, tapeEntryFor, typedGraph, type Fixture, type Script } from "./support/simulate.ts";
import { modelRun, type Model, type Outcome, type World } from "./support/model.ts";

type Built = { [key: string]: JsonValue };
type Entry = { answer?: JsonValue; exit?: number; reply?: string; files?: Record<string, string>; sleep_before?: number | undefined; sleep_after?: number | undefined };
type Tape = { node_timeout?: number; concurrency?: number; item_concurrency?: number; agents: Record<string, Entry>; gates: Record<string, string> };
const DEEP = process.env["GAUNTLET_DEEP"] === "1";
const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261124");
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (DEEP ? 400 : 80));
const COMMAND = "/srv/wf-stable/bin/step";
const ENV = corpusEnv({ argvStableRoots: ["/srv/wf-stable"], residency: { residentFiles: [COMMAND], realpaths: {}, linkedWorktrees: [] } });

const nodesOf = (doc: Built): Built[] => (((doc["nodes"] as JsonValue[] | undefined) ?? []) as JsonValue[]) as Built[];
const asDoc = (b: Built): JsonObject => b as JsonObject;
const asBuilt = (d: JsonObject): Built => structuredClone(d) as Built;

/** `rework` and `consolidate` are lifted out; effects are staged on every seat alias so the receipt census passes. */
function prepare(seed: number, size: number): { readonly graph: JsonObject; readonly script: Script } {
  const made = gauntletCase(seed, size);
  const r = rng((seed ^ 0xc0ff_ee00) >>> 0);
  const doc = asBuilt(made.graph);
  const agents: Record<string, Entry> = structuredClone(((made.tape as JsonObject)["agents"] as Record<string, Entry>) ?? {});
  const gates = structuredClone(((made.tape as JsonObject)["gates"] as Record<string, string>) ?? {});
  for (const node of nodesOf(doc)) {
    delete node["rework"];
    delete node["consolidate"];
    const effects = node["effects"] as JsonValue[] | undefined;
    if (effects !== undefined) {
      const file = String(((effects[0] as Built | undefined) ?? {})["file"]);
      const entry = agents[String(node["id"])];
      if (node["fanout"] !== undefined) delete node["effects"];
      else if (entry !== undefined) for (const k of [`${String(node["id"])}#0`, String(node["id"])]) if (agents[k] !== undefined) agents[k].files = { [file]: "staged" };
      else agents[String(node["id"])] = { answer: { n: String(node["id"]) }, files: { [file]: "staged" } };
    }
    // A plain agent or an echo is now and then a command that prints the same answer.
    if (Object.keys(node).every((key) => ["id", "type", "after", "goal", "output"].includes(key)) && ["agent", "echo"].includes(String(node["type"])) && r.chance(0.4)) {
      if (node["type"] === "echo") agents[String(node["id"])] = { answer: node["output"] as JsonValue };
      delete node["goal"];
      delete node["output"];
      Object.assign(node, { type: "exec", argv: [COMMAND], parse: "json" });
    }
    const fan = node["fanout"] as Built | undefined;
    const items = fan?.["items"] as JsonValue[] | undefined;
    if (items !== undefined && items.length > 1 && r.chance(0.3)) fan!["quorum"] = Math.max(1, items.length - 1);
  }
  // A seat's fate applies to every tape key that aliases it, record key and bare alias alike.
  const seats = new Map<string, string[]>();
  for (const key of Object.keys(agents)) {
    const m = /^(.*)#(\d+)$/u.exec(key);
    const seat = m === null ? `${key}#0` : `${m[1] ?? ""}#${m[2] ?? ""}`;
    const list = seats.get(seat) ?? [];
    list.push(key);
    seats.set(seat, list);
  }
  for (const keys of seats.values()) {
    const answer = (agents[keys[0] as string] as Entry).answer;
    if (answer === undefined) continue;
    const dead = r.chance(0.22)
      ? { exit: 1, reply: `child ${String(keys[0])} died: signal` }
      : r.chance(0.14)
        ? { exit: 1, reply: ["note", "```json", JSON.stringify(answer), "```"].join("\n") }
        : undefined;
    if (dead === undefined) continue;
    for (const key of keys) agents[key] = { ...dead, ...((agents[key] as Entry).files === undefined ? {} : { files: (agents[key] as Entry).files }) };
  }
  const tape: Tape = { node_timeout: 60, concurrency: 1 + r.int(3), agents, gates };
  return { graph: asDoc(doc), script: tape as unknown as Script };
}

const fixtureOf = (name: string, graph: JsonObject, script: Script): Fixture => {
  const typed = typedGraph(graph);
  return { name, graph: typed.graph, wire: typed.wire, script, trace: {} as JsonObject };
};

/** An `answer` answers; a non-zero exit with a last fenced block is a partial; only a repo-free,
 *  publish-free `recon`/`review` with a full answer releases. */
function worldOf(graph: JsonObject, script: Script): World {
  const lastFence = /```json\n([\s\S]*?)\n```(?!.*```json)/u;
  const byId = new Map(nodesOf(asBuilt(graph)).map((n) => [String(n["id"]), n]));
  const outcomes = (id: string, seat: number): Outcome => {
    const entry = tapeEntryFor(script.agents ?? {}, seat === 0 ? id : `${id}.${String(seat)}`);
    if ((entry.exit ?? 0) === 0) return { status: "done", output: entry.answer as JsonValue };
    const m = lastFence.exec(entry.reply ?? "");
    return m === null ? { status: "failed" } : { status: "partial", output: JSON.parse(m[1] as string) as JsonValue };
  };
  return {
    gateAnswers: script.gates ?? {},
    outcomes,
    released: (id) => {
      const n = byId.get(id);
      if (n === undefined || n["type"] !== "agent") return false;
      if (n["shape"] !== "recon" && n["shape"] !== "review") return false;
      if (n["repo"] !== undefined || n["publishes"] === true) return false;
      const oc = outcomes(id, 0);
      if (oc.status !== "partial" || oc.output === null || typeof oc.output !== "object" || Array.isArray(oc.output)) return false;
      const required = (((n["schema"] as Built | undefined)?.["required"] as JsonValue[] | undefined) ?? []).map(String);
      return required.every((k) => Object.hasOwn(oc.output as Built, k)); // the empty tail is the whole claim
    },
  };
}

const width = { most: 0 };
const commands = { done: 0, failed: 0 };
function run(name: string, graph: JsonObject, script: Script): JsonObject {
  const started = new Set<string>();
  const { trace, records } = simulate({ ...fixtureOf(name, graph, script), observe: (event) => {
    width.most = Math.max(width.most, event.wave.nodes);
    if (event.kind === "spawn") started.add(event.node);
  } });
  for (const [id] of records) started.delete(id);
  for (const row of Object.values(trace["nodes"] as Record<string, JsonObject>)) if (row["type"] === "exec" && (row["status"] === "done" || row["status"] === "failed")) commands[row["status"]] += 1;
  if (trace["verdict"] !== "held") assert.deepEqual([...started], [], `${name}: the run is over and these nodes it started have no record, in ${JSON.stringify(graph).slice(0, 900)}`);
  return trace;
}

/** A graph with branches that abort or join `wait:any`, where a schedule may move the outcome. */
function raced(graph: JsonObject, trace: JsonObject): boolean {
  const nodes = nodesOf(asBuilt(graph));
  const chain = nodes.every((node, at) => at === 0 || ((node["after"] ?? []) as JsonValue[]).includes(String(nodes[at - 1]?.["id"])));
  return !chain && (String(trace["runner_exit"]).startsWith("aborted by") || nodes.some((node) => node["wait"] === "any"));
}

type EndState = { readonly statuses: Readonly<Record<string, string>>; readonly verdict: string };
function engineEndStates(graph: JsonObject, trace: JsonObject): EndState {
  const rows = (trace["nodes"] as JsonObject | undefined) ?? {};
  const statuses: Record<string, string> = {};
  for (const node of nodesOf(asBuilt(graph)))
    statuses[String(node["id"])] = String(((rows[String(node["id"])] as JsonObject | undefined) ?? {})["status"] ?? "absent");
  return { statuses, verdict: String(trace["verdict"]) };
}
const modelEndStates = (model: Model): EndState => ({
  statuses: Object.fromEntries(Object.entries(model.statuses).map(([id, s]) => [id, s === "held" ? "pending" : s])),
  verdict: model.verdict,
});
function diffOf(engine: EndState, model: EndState, verdictRow?: string): string {
  const ids = [...new Set([...Object.keys(engine.statuses), ...Object.keys(model.statuses)])].sort();
  const rows = ids.filter((id) => engine.statuses[id] !== model.statuses[id])
    .map((id) => `  ${id}: engine ${String(engine.statuses[id])}, model ${String(model.statuses[id])}`);
  if (verdictRow !== undefined) rows.push(verdictRow);
  return rows.join("\n");
}

function relationDiff(a: EndState, b: EndState): string {
  const rows = Object.keys({ ...a.statuses, ...b.statuses })
    .filter((id) => a.statuses[id] !== b.statuses[id])
    .map((id) => `  ${id}: ${String(a.statuses[id] ?? "absent")} vs ${String(b.statuses[id] ?? "absent")}`);
  if (rows.length > 0) return rows.join("\n");
  return a.verdict === b.verdict ? "" : `  verdict: ${a.verdict} vs ${b.verdict}`;
}

function checkAgainstModel(i: number, label: string, graph: JsonObject, script: Script, base: EndState, sim: { readonly trace: JsonObject }, failures: string[]): void {
  assert.notEqual(String(sim.trace["runner_exit"]), "graph stuck", `${label}: the planner ran out of actions on an admitted graph`);
  const model = modelRun(graph, worldOf(graph, script));
  const end = modelEndStates(model);
  const ids = [...new Set([...Object.keys(base.statuses), ...Object.keys(end.statuses)])].sort();
  const diff = ids.filter((id) => base.statuses[id] !== end.statuses[id]);
  if (diff.length === 0 && base.verdict === end.verdict) return;
  const dump = `  engine: ${JSON.stringify(base.statuses)}\n  model: ${JSON.stringify(end.statuses)}\n  rows: ${JSON.stringify(sim.trace["nodes"]).slice(0, 1800)}\n  orig: ${JSON.stringify(graph).slice(0, 1400)}`;
  const still = (doc: JsonObject): boolean => {
    try {
      if (validate(doc, ENV).ok === false) return false;
      const e = engineEndStates(doc, simulate(fixtureOf("f7-shrunk", doc, script)).trace);
      const m = modelEndStates(modelRun(doc, worldOf(doc, script)));
      const diff = Object.keys(e.statuses).filter((id) => e.statuses[id] !== m.statuses[id] && id in m.statuses)
        .concat(Object.keys(m.statuses).filter((id) => !(id in e.statuses)));
      return diff.length > 0 || e.verdict !== m.verdict;
    } catch { return false; }
  };
  const shrunk = shrinkDoc(graph, still);
  failures.push(`GAUNTLET_SEED=${String(SEED)} ${label} (case ${String(i)}):\n${diffOf(pick(base, diff), pick(end, diff), base.verdict === end.verdict ? undefined : `  verdict: engine ${base.verdict}, model ${end.verdict}`)}\n${dump}\n  shrunk (${String(shrunk.evals)} evals${shrunk.capped ? ", capped" : ""}): ${JSON.stringify(shrunk.doc).slice(0, 1600)}`);
}
const pick = (e: EndState, keep: readonly string[]): EndState =>
  ({ statuses: Object.fromEntries(keep.map((id) => [id, String(e.statuses[id] ?? "absent")])), verdict: e.verdict });

const admits = (t: string, doc: JsonObject): void => {
  const result = validate(doc, ENV);
  assert.ok(result.ok !== false, `${t}: the relation produced a refused document: ${JSON.stringify(result.ok === false ? result.errors.slice(0, 2) : null)}`);
};

/** Rename ids through a bijection, every ref site with its head. */
function renamed(graph: JsonObject, script: Script): { readonly graph: JsonObject; readonly script: Script; readonly back: (id: string) => string } {
  const doc = asBuilt(graph);
  const tape: Tape = structuredClone(script as unknown as Tape);
  const fresh = (id: string): string => `rn${id}`; // `rn`, not `rn-`: when heads are [A-Za-z0-9_]
  const back = (id: string): string => id.startsWith("rn") ? id.slice(2) : id;
  const refHead = (ref: string): string => { const [head = "", ...rest] = ref.split("."); return [fresh(head), ...rest].join("."); };
  for (const node of nodesOf(doc)) {
    for (const key of ["after", "order_only"] as const)
      if (Array.isArray(node[key])) node[key] = (node[key] as JsonValue[]).map((a) => fresh(String(a)));
    if (Array.isArray(node["inputs"])) node["inputs"] = (node["inputs"] as JsonValue[]).map((x) => refHead(String(x)));
    if (typeof node["when"] === "string") node["when"] = (node["when"] as string).replace(/^out\.([A-Za-z0-9_-]+)/u, (_m, h: string) => `out.${fresh(h)}`);
    // `alternate_validation` is a node id in a value position, not a ref: it travels as a bare id.
    if (typeof node["alternate_validation"] === "string") node["alternate_validation"] = fresh(String(node["alternate_validation"]));
    if (node["keys"] !== undefined && typeof node["keys"] === "object") node["keys"] = Object.fromEntries(Object.entries(node["keys"] as Built).map(([label, ref]) => [label, refHead(String(ref))]));
    if (node["requires"] !== undefined && typeof node["requires"] === "object") node["requires"] = Object.fromEntries(Object.entries(node["requires"] as Built).map(([anc, paths]) => [fresh(anc), paths]));
    const fan = node["fanout"] as Built | undefined;
    if (fan !== undefined && typeof fan["items_from"] === "string") fan["items_from"] = refHead(String(fan["items_from"]));
    node["id"] = fresh(String(node["id"]));
  }
  if (doc["result"] !== undefined) doc["result"] = fresh(String(doc["result"]));
  tape.agents = Object.fromEntries(Object.entries(tape.agents ?? {}).map(([key, entry]) => { const [id, tail] = key.split("#"); return [tail === undefined ? fresh(id ?? "") : `${fresh(id ?? "")}#${tail}`, entry]; }));
  tape.gates = Object.fromEntries(Object.entries(tape.gates ?? {}).map(([id, ans]) => [fresh(id), ans]));
  return { graph: asDoc(doc), script: tape as unknown as Script, back };
}

/** Reorder the node list and some independent `after`/`order_only`/`inputs`/`keys` members. */
function reordered(graph: JsonObject, r: Rng): JsonObject {
  const doc = asBuilt(graph);
  const nodes = nodesOf(doc);
  for (let at = nodes.length - 1; at > 0; at -= 1) { const j = r.int(at + 1); const hold = nodes[at] as Built; nodes[at] = nodes[j] as Built; nodes[j] = hold; }
  doc["nodes"] = nodes;
  for (const node of nodes) {
    for (const key of ["after", "order_only", "inputs"])
      if (Array.isArray(node[key]) && r.chance(0.5)) node[key] = (node[key] as JsonValue[]).slice().reverse();
    if (node["keys"] !== undefined && typeof node["keys"] === "object" && r.chance(0.5))
      node["keys"] = Object.fromEntries(Object.entries(node["keys"] as Built).reverse());
  }
  return asDoc(doc);
}

/** Latencies and caps move; item sleeps stay put under a declared quorum. */
function rescheduled(graph: JsonObject, script: Script, r: Rng): Script {
  const tape: Tape = structuredClone(script as unknown as Tape);
  tape.concurrency = r.int(3) + 1;
  tape.item_concurrency = r.int(3) + 1;
  const celled = new Set(nodesOf(asBuilt(graph)).filter((n) => (n["fanout"] as Built | undefined)?.["quorum"] !== undefined).map((n) => String(n["id"])));
  for (const [key, entry] of Object.entries(tape.agents ?? {})) {
    const node = key.split("#")[0] ?? "";
    if (key.includes("#") && celled.has(node)) continue;
    entry.sleep_before = r.chance(0.4) ? r.int(3) : undefined;
    entry.sleep_after = r.chance(0.4) ? r.int(3) : undefined;
  }
  return tape as unknown as Script;
}

/** Splice an echo onto the first un-named edge the flow crossed, with the producer as its `after`. */
function splicedEdge(graph: JsonObject, statuses: Readonly<Record<string, string>>): JsonObject | undefined {
  for (const b of nodesOf(asBuilt(graph))) {
    if (b["type"] === "join") continue;
    const namedByB = (a: string): boolean =>
      (typeof b["when"] === "string" && (b["when"] as string).includes(`out.${a}.`))
      || (Array.isArray(b["inputs"]) && (b["inputs"] as JsonValue[]).some((x) => String(x).split(".")[0] === a))
      || (b["requires"] !== undefined && typeof b["requires"] === "object" && Object.hasOwn(b["requires"] as object, a))
      || (Array.isArray(b["order_only"]) && (b["order_only"] as JsonValue[]).some((x) => String(x) === a))
      || (b["fanout"] !== undefined && typeof (b["fanout"] as Built)["items_from"] === "string"
        && ((b["fanout"] as Built)["items_from"] as string).split(".")[0] === a);
    for (const a of (Array.isArray(b["after"]) ? (b["after"] as JsonValue[]).map(String) : [])) {
      if (statuses[a] !== "done" || !["done", "partial"].includes(statuses[String(b["id"])] ?? "") || namedByB(a)) continue;
      const doc = asBuilt(graph);
      const nodes = nodesOf(doc);
      for (const node of nodes)
        if (String(node["id"]) === String(b["id"])) node["after"] = (node["after"] as JsonValue[]).filter((x) => String(x) !== a).concat("f7e1");
      nodes.push({ id: "f7e1", type: "echo", output: { spliced: 1 }, after: [a] });
      doc["nodes"] = nodes;
      return asDoc(doc);
    }
  }
  return undefined;
}

test(`F7 model + metamorphic: ${String(CASES)} seeded graphs, five relations, statuses and the verdict`, () => {
  const failures: string[] = [];
  const exercised = { rename: 0, reorder: 0, added: 0, splice: 0, caps: 0, raced: 0 };
  const catchAs = (label: string, seed: number, thrown: unknown): void => {
    failures.push(`GAUNTLET_SEED=${String(seed)} ${label}: ${thrown instanceof Error ? thrown.message.slice(0, 300) : String(thrown)}`);
  };
  const only = (process.env["GAUNTLET_ONLY"] ?? "").split(",").filter((s) => s !== "").map(Number).filter(Number.isInteger);
  for (let i = 0; i < CASES; i += 1) {
    if (only.length > 0 && !only.includes(i)) continue;
    const seed = (SEED + i * 7919) >>> 0;
    const { graph, script } = prepare(seed, 3 + (i % 18));
    admits(`seed ${String(seed)}`, graph);
    const r = rng((seed ^ 0x51ed_2704) >>> 0);
    let trace: JsonObject;
    let shifted: JsonObject;
    try {
      trace = run("f7", graph, script);
      shifted = run("f7-caps", graph, rescheduled(graph, script, r));
    } catch (thrown) { catchAs("records", seed, thrown); continue; }
    if (raced(graph, trace) || raced(graph, shifted)) { exercised.raced += 1; continue; }
    const base = engineEndStates(graph, trace);
    try { checkAgainstModel(i, `seed ${String(seed)}`, graph, script, base, { trace }, failures); }
    catch (thrown) { catchAs("model", seed, thrown); }
    try {
      const moved = renamed(graph, script);
      admits(`rename ${String(seed)}`, moved.graph);
      const after = engineEndStates(moved.graph, run("f7-rename", moved.graph, moved.script));
      // the ids moved, so compare through the bijection: a rename may not move a status or the verdict.
      const relabelled: EndState = { statuses: Object.fromEntries(Object.entries(after.statuses).map(([id, s]) => [moved.back(id), s])), verdict: after.verdict };
      if (relationDiff(base, relabelled) !== "") failures.push(`GAUNTLET_SEED=${String(seed)} rename:\n${relationDiff(base, relabelled)}`);
      exercised.rename += 1;
    } catch (thrown) { catchAs("rename", seed, thrown); }
    try {
      const moved = reordered(graph, r);
      admits(`reorder ${String(seed)}`, moved);
      const after = engineEndStates(moved, run("f7-reorder", moved, script));
      if (relationDiff(base, after) !== "") failures.push(`GAUNTLET_SEED=${String(seed)} reorder:\n${relationDiff(base, after)}`);
      exercised.reorder += 1;
    } catch (thrown) { catchAs("reorder", seed, thrown); }
    try {
      const doc = asBuilt(graph);
      doc["nodes"] = [...nodesOf(doc), { id: "f7-added", type: "echo", output: { added: 1 } }];
      admits(`added ${String(seed)}`, asDoc(doc));
      const after = engineEndStates(asDoc(doc), run("f7-added", asDoc(doc), script));
      const expect: EndState = { statuses: { ...base.statuses, "f7-added": "done" }, verdict: base.verdict };
      if (relationDiff(expect, after) !== "") failures.push(`GAUNTLET_SEED=${String(seed)} added:\n${relationDiff(expect, after)}`);
      exercised.added += 1;
    } catch (thrown) { catchAs("added", seed, thrown); }
    try {
      const moved = splicedEdge(graph, base.statuses);
      if (moved !== undefined) { // a graph whose every edge is read by name has no splice to try
        admits(`splice ${String(seed)}`, moved);
        const after = engineEndStates(moved, run("f7-splice", moved, script));
        const expect: EndState = { statuses: { ...base.statuses, "f7e1": "done" }, verdict: base.verdict };
        if (relationDiff(expect, after) !== "") failures.push(`GAUNTLET_SEED=${String(seed)} splice:\n${relationDiff(expect, after)}`);
      }
      if (moved !== undefined) exercised.splice += 1; // a real splice, not a case that had none to try
    } catch (thrown) { catchAs("splice", seed, thrown); }
    try {
      const after = engineEndStates(graph, shifted);
      if (relationDiff(base, after) !== "") failures.push(`GAUNTLET_SEED=${String(seed)} caps/latencies:\n${relationDiff(base, after)}`);
      exercised.caps += 1;
    } catch (thrown) { catchAs("caps", seed, thrown); }
  }
  console.log("f7 model: no row is tolerated");
  for (const [relation, n] of Object.entries(exercised))
    console.log(`f7 relation ${relation}: ${String(n)}/${String(CASES)} cases`);
  console.log(`f7 width: ${String(width.most)} nodes live at once`);
  assert.ok(width.most > 1 || only.length > 0, "no case ran two nodes at once, so no schedule was tried");
  console.log(`f7 commands: ${String(commands.done)} done, ${String(commands.failed)} failed`);
  assert.ok((commands.done > 0 && commands.failed > 0) || only.length > 0, "no command ran, or none failed");
  assert.deepEqual(failures, [], "the model closes every graph the way the engine does, and no relation moves an outcome");
});

const REFERENCE_LAWS: readonly {
  readonly law: string; readonly graph: JsonObject; readonly script: Script;
  readonly statuses: Readonly<Record<string, string>>; readonly verdict: string;
}[] = [
  {
    law: "an aborted run never spawns the node armed after the death",
    graph: { nodes: [
      { id: "n0", type: "agent", goal: "g0", on_fail: "abort" },
      { id: "n1", type: "gate", after: ["n0"], options: ["ok"], wait: { wait_s: 2 } },
      { id: "n2", type: "agent", goal: "g2", after: ["n1"] }] },
    script: { node_timeout: 60, gates: {}, agents: { n0: { exit: 1, reply: "boom" }, n2: { answer: { ok: true } } } },
    statuses: { n0: "failed", n1: "pending", n2: "pending" }, verdict: "failed",
  },
  {
    law: "a join waits for the on_fail arm to catch a death, and reads that leg as skipped",
    graph: { nodes: [
      { id: "n3", type: "agent", goal: "g", on_fail: "skip" },
      { id: "n4", type: "join", after: ["n3", "n5"], keys: { n3_n: "n3.n", n5_n: "n5.n" }, wait: "terminal" },
      { id: "n5", type: "agent", goal: "g5" }] },
    script: { node_timeout: 60, gates: {}, agents: { n3: { exit: 1, reply: "boom" }, n5: { answer: { n: "n5", verdict: "ship" } } } },
    statuses: { n3: "skipped", n4: "done", n5: "done" }, verdict: "done",
  },
  {
    law: "a settled fork whose every edge is untaken fails the close",
    graph: { nodes: [
      { id: "n4", type: "gate", wait: { wait_s: 1 } },
      { id: "n5", type: "gate", after: ["n4"], when: "out.n4.verdict == 'ship'" },
      { id: "n6", type: "agent", after: ["n4"], when: "out.n4.verdict == 'ship'", goal: "goal of n6" },
      { id: "n9", type: "gate", after: ["n5"] },
      { id: "n10", type: "join", after: ["n9"], keys: { n9_n: "n9.n" } }] },
    script: { node_timeout: 60, gates: {}, agents: { n6: { answer: { n: "n6", verdict: "ship" } } } },
    statuses: { n4: "done", n5: "skipped", n6: "skipped", n9: "skipped", n10: "skipped" }, verdict: "failed",
  },
];

test("the model and the engine obey the three boundary laws", () => {
  for (const { law, graph, script, statuses, verdict } of REFERENCE_LAWS) {
    const sim = simulate(fixtureOf(`f7-law-${law}`, graph, script));
    assert.deepEqual(engineEndStates(graph, sim.trace), { statuses, verdict }, `${law}: the engine moved off the law`);
    assert.deepEqual(modelEndStates(modelRun(graph, worldOf(graph, script))), { statuses, verdict }, `${law}: the model moved off the law`);
  }
});
