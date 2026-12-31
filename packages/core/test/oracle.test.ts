import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { REF_COMMIT } from "../../../parity/reference.ts";
import { defHash, efp, type WireNodes } from "../src/engine/fingerprint.ts";
import { buildInputs } from "../src/engine/inputs.ts";
import { fanoutAgentItems, fanoutPlan } from "../src/engine/fanout.ts";
import type { NodeRecord } from "../src/engine/state.ts";
import type { AgentNode, Graph, JsonObject, JsonValue, Node, NodeId } from "../src/grammar/types.ts";
import { recordsFromEntries, recordsFromTrace, typedGraph, loadFixture, type Fixture } from "./support/simulate.ts";

const ORACLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "parity", "oracle");
const FIXTURE_DIR = join(ORACLE_DIR, "..", "run-fixtures");

type Oracle = { readonly ref_commit: string };
type FpEntry = { readonly def_hash: string; readonly efp: string };
type GoalRow = { readonly index: number; readonly item: JsonValue; readonly goal: string; readonly drift?: string };
type InputsCase = { readonly section: string; readonly error: string | null };
type SyntheticCase = { readonly graph: JsonObject; readonly records: Readonly<Record<string, JsonValue>> };

function oracle<T extends Oracle>(file: string): T {
  return JSON.parse(readFileSync(join(ORACLE_DIR, file), "utf8")) as T;
}

type FpOracle = Oracle & { readonly nodes: Record<string, Record<string, FpEntry>> };
type GoalsOracle = Oracle & { readonly nodes: Record<string, Record<string, GoalRow[] | { fail: string }>> };
type InputsOracle = Oracle & { readonly cases: Record<string, Record<string, InputsCase>> };
type SynthOracle = Oracle & { readonly cases: Record<string, SyntheticCase> };

const FP = oracle<FpOracle>("efp.json");
const GOALS = oracle<GoalsOracle>("goals.json");
const INPUTS = oracle<InputsOracle>("inputs.json");
const SYNTH = oracle<SynthOracle>("synthetic.json");

function caseGraphs(): Map<string, { readonly graph: Graph; readonly wire: WireNodes; readonly records: Map<NodeId, NodeRecord> }> {
  const out = new Map<string, { readonly graph: Graph; readonly wire: WireNodes; readonly records: Map<NodeId, NodeRecord> }>();
  for (const name of Object.keys(FP.nodes).sort()) {
    if (existsSync(join(FIXTURE_DIR, name, "graph.json"))) {
      const fixture: Fixture = loadFixture(FIXTURE_DIR, name);
      out.set(name, { graph: fixture.graph, wire: fixture.wire, records: recordsFromTrace(fixture) });
    } else {
      const synthetic = SYNTH.cases[name];
      assert.ok(synthetic !== undefined, `oracle case '${name}' has neither a fixture dir nor a synthetic entry`);
      const loaded = typedGraph(synthetic.graph);
      out.set(name, { graph: loaded.graph, wire: loaded.wire, records: recordsFromEntries(loaded.wire, synthetic.records) });
    }
  }
  return out;
}

function outputsOf(records: ReadonlyMap<NodeId, NodeRecord>): Map<NodeId, JsonValue> {
  const out = new Map<NodeId, JsonValue>();
  for (const [id, record] of records) {
    if ((record.status === "done" || record.status === "partial") && record.output !== undefined) {
      out.set(id, record.output);
    }
  }
  return out;
}

const cases = caseGraphs();

test(`the oracle corpus is the pinned reference (${REF_COMMIT})`, () => {
  for (const file of [FP, GOALS, INPUTS, SYNTH] as readonly Oracle[]) {
    assert.equal(file.ref_commit, REF_COMMIT);
  }
  assert.ok(Object.keys(FP.nodes).length >= 26, `expected fixtures plus synthetic cases, got ${String(Object.keys(FP.nodes).length)}`);
});

test("def_hash and efp reproduce the reference for every node", () => {
  const problems: string[] = [];
  for (const [name, entry] of cases) {
    const memo = new Map<string, string>();
    for (const [id, want] of Object.entries(FP.nodes[name] as Record<string, FpEntry>)) {
      const stored = entry.wire.get(id as NodeId) as JsonObject;
      const got = {
        def_hash: defHash(stored),
        efp: efp(entry.wire, stored, memo),
      };
      for (const field of ["def_hash", "efp"] as const) {
        if (got[field] !== want[field]) problems.push(`${name}/${id}.${field}: got ${got[field]}, want ${want[field]}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("fan-out item goals reproduce the reference", () => {
  const problems: string[] = [];
  for (const [name, entry] of cases) {
    const forGraph = GOALS.nodes[name];
    if (forGraph === undefined) continue;
    for (const [id, want] of Object.entries(forGraph)) {
      const node = entry.graph.nodes.find((each: Node) => each.id === id) as AgentNode;
      const plan = fanoutPlan(node, outputsOf(entry.records), new Set(), new Set(entry.graph.nodes.map((each: Node) => each.id)));
      if ("fail" in plan) {
        assert.deepEqual(want, { fail: "fanout_empty" }, `${name}/${id}: unexpected fanout_empty`);
        continue;
      }
      const rows = fanoutAgentItems(node, plan);
      const expected = want as GoalRow[];
      if (rows.length !== expected.length) {
        problems.push(`${name}/${id}: ${String(rows.length)} items, want ${String(expected.length)}`);
        continue;
      }
      rows.forEach((row, i) => {
        if (row.goal !== expected[i]?.goal) problems.push(`${name}/${id}[${String(i)}]: got ${JSON.stringify(row.goal)}, want ${JSON.stringify(expected[i]?.goal)}`);
        if (row.drift !== expected[i]?.drift) problems.push(`${name}/${id}[${String(i)}].drift: got ${JSON.stringify(row.drift)}, want ${JSON.stringify(expected[i]?.drift)}`);
        if (JSON.stringify(plan.items[i]) !== JSON.stringify(expected[i]?.item)) {
          problems.push(`${name}/${id}[${String(i)}].item: got ${JSON.stringify(plan.items[i])}, want ${JSON.stringify(expected[i]?.item)}`);
        }
      });
    }
  }
  assert.deepEqual(problems, []);
});

test("the ## Inputs section reproduces the reference", () => {
  const problems: string[] = [];
  for (const [name, entry] of cases) {
    const forGraph = INPUTS.cases[name];
    if (forGraph === undefined) continue;
    for (const [id, want] of Object.entries(forGraph)) {
      const node = entry.graph.nodes.find((each: Node) => each.id === id);
      assert.ok(node !== undefined, `${name}/${id}: oracle names an absent node`);
      const got = buildInputs(node, {
        graph: entry.graph,
        records: entry.records,
        outputs: outputsOf(entry.records),
        // The oracle pins the run-relative `nodes/<head>.json`; a real run passes the run dir's absolute path.
        nodeRecordFile: (id: string) => `nodes/${id}.json`,
      });
      if (got.section !== want.section) {
        problems.push(`${name}/${id}.section:\n  got  ${JSON.stringify(got.section)}\n  want ${JSON.stringify(want.section)}`);
      }
      if ((got.error ?? null) !== want.error) {
        problems.push(`${name}/${id}.error: got ${JSON.stringify(got.error ?? null)}, want ${JSON.stringify(want.error)}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
