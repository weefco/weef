// Validator differential fuzz: key order and re-serialization do not change the door's verdict, through `parity/validate-diff.ts
// --stdin-pairs`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/grammar/validate.ts";
import { DoorFault } from "../src/grammar/errors.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";
import { gauntletCase, mutateDoc, rng, shrinkDoc } from "./support/gen.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { referenceExport } from "../../../parity/reference.ts";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const DEEP = process.env["GAUNTLET_DEEP"] === "1";
/** The deep leg plays hermes-workflows, which needs a python3 on the PATH and an export of the reference. */
const ref = referenceExport();
const hasPython = spawnSync("python3", ["-c", "raise SystemExit(0)"], { encoding: "utf8" }).status === 0;
const deepWhy = !DEEP ? "deep tier only: set GAUNTLET_DEEP=1"
  : !hasPython ? "no python3 on the PATH: the reference oracle needs it"
  : ref === "" || !existsSync(join(ref, "wf.py")) ? "no reference export: export WEEF_REF" : false;
const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261125") >>> 0;

// Junk documents built from the shapes the law branches on.
const ID_POOL = ["a", "b", "c", "d", "", "a/b", null, 1] as const;
const ANY: readonly JsonValue[] = [null, "", 0, 1, -1, true, false, [], [1], {}, { a: 1 }, "x"];
const TYPES = ["agent", "gate", "echo", "join", "", "AGENT", null, 1] as const;
const LISTS: readonly JsonValue[] = [[], ["a"], ["a", "b"], ["a", "ghost"], ["a", "a"], ["", "a"], [1], "a", null];
const ARGVS: readonly JsonValue[] = [["/usr/bin/python3", "-c", "raise SystemExit(0)"], ["/bin/sh", "-c", "exit 0"],
  ["/usr/bin/false", "--", "x"], ["/usr/bin/python3", "--version"], ["/usr/bin/python3", "-X", "foo", "s.py"],
  ["/usr/bin/python3", "-c"], ["/nope/x.sh"], ["python3"], ["~/s.sh"], ["/usr/bin/python3", "{run.SCRIPT}"],
  [""], "not-a-list", [], [1]];
const WAITS: readonly JsonValue[] = [{}, { wait_s: 1 }, { until_argv: ARGVS[0] ?? null }, { until_argv: ["/nope/x.sh"], every_s: 0 },
  { until_argv: ["/usr/bin/python3", "{run.SCRIPT}"] }, { until_argv: [], timeout_s: 99999 }, { nope: 1 },
  { wait_s: 1, check_timeout_s: 5 }, { until_argv: ARGVS[1] ?? null, check_timeout_s: 0 },
  "terminal", null, []];
const FANOUTS: readonly JsonValue[] = [{}, { items: [] }, { items: [{ goal: "x" }], goal: "do {item}" },
  { items_from: "a.out", goal: "x" }, { items_from: 1 }, { items_from: "" },
  { items: [1], quorum: 0, precheck_argv: ["/nope/x.sh"] },
  { items: ["a"], goal: "", ledger: [{ path: "x" }] },
  { items: [{ goal: "" }], goal: "g" }, "x", null];
const WHENS: readonly JsonValue[] = ["out.a.ok", "out.a.ok == 1", "out.z.ok", "out.a.ok and out.b.ok == 2", "1 == 1",
  "(out.a.ok", "out.a.ok ==", "not out.a.ok", "out.a", "", null, 1];
const SCHEMAS: readonly JsonValue[] = [{}, { type: "object" }, { type: "nope" }, { properties: 1 },
  { required: ["a"], properties: { a: { type: "string" } } },
  { minItems: 1, enum: [1] }, { nope: 1 }, { items: 1 }, []];
const NODE_VALUES: Readonly<Record<string, readonly JsonValue[]>> = {
  id: ID_POOL, type: TYPES, goal: ANY, context: ANY, after: LISTS,
  after_partial: [true, false, "x", null, 1], order_only: LISTS, when: WHENS,
  display_title: ["", "Fix it", "x".repeat(101), null, 1], read_only: [true, false, "yes", null], mode: ["agent", "single_call", "", null, 1],
  on_skip: ["pass", "prune", "", "PASS", null],
  on_fail: ["skip", "abort", "a", "", "ghost", null, 1],
  requires: [{}, { a: ["ok"] }, { ghost: ["ok"] }, { a: ["ok", "nope"] }, 1],
  inputs: [{}, { a: ["ok"] }, { a: ["ok", "nope.path"] }, "x"],
  wake_tier: ["full", "quiet", "silent", "", "FULL", null],
  bead_close: ANY, by: [{}, { opt: { a: "x" } }, 1], where: [{}, { in: "done" }, { param: "p" }, 1],
  output: ANY, publishes: [true, false, "yes"], effects: ANY, keys: [{}, { k: "a.out" },
  { k: "ghost.x" }, { k: "" }, null],
  options: [[], ["a"], ["a", "a"], ["", "a"], null], default_option: ["a", "", "ghost", null, 1],
  question: ANY, hold_timeout: [0, 1, 3600, 999999, "x", null], wait: WAITS,
  suite_proof: ANY, fanout: FANOUTS, tools: [null, [], ["a"], "a"],
  toolsets: [null, [], "none", ["a"], "a"], model: ["", "m", null, 1],
  provider: ["", " p ", "p", null], model_policy: [{}, { require_model: true },
  { require_model: "yes" }, { nope: 1 }],
  fallback_models: [[], ["m"], ["m", "m"], ["m", "m", "m", "m", "m", "m", "m", "m", "m"], "m"],
  reasoning: ["none", "xhigh", "turbo", "", null, 1], schema: SCHEMAS,
  shape: ["quick", "recon", "nope", null, 1], timeout: [0, 60, "x", null, true],
  max_turns: [0, 40, -1, "x", null], run_budget: [{}, { task_total_s: 1 }, { nope: 1 }, 1],
  budget: [{}, { task_total_s: 1 }, 1], max_retry_wall_s: [0, 10, "x", null],
  retry: [{}, { mode: "transient" }, { mode: "nope", transient: 99 }, 1],
  repo: ["", " repo ", "x", null, 1], agent: ANY,
};
const GRAPH_VALUES: Readonly<Record<string, readonly JsonValue[]>> = {
  name: ["", "g", null, 1], description: ["", "d", null], grammar: ["wf/1", "", "wf/2", 1],
  defaults: [{}, { timeout: 60 }, { nope: 1 }, { retry: { mode: "nope" } },
  { context: "{run.K}" }, { reasoning: "turbo" }, { after_partial: true }, { after_partial: "yes" }, null],
  run_context: [{}, { K: { kind: "pin", value: "v" } }, { K: { nope: 1 } }, { K: 1 }, null],
  wake_tier: ["full", "silent", "nope", null], maxConcurrency: [0, 2, 99999, "x", null],
  max_concurrency: [0, 2, "x"], provenance: [{}, { source: "s" }, { nope: 1 }],
  params: [{}, { K: { kind: "pin", value: "v" } }, { K: { nope: 1 } }],
  include: ["lib/done", "", { nodes: [] }, 1],
};

function randNode(r: ReturnType<typeof rng>): JsonObject {
  const node: Record<string, JsonValue> = { id: r.pick(ID_POOL) };
  if (r.chance(0.9)) node["type"] = r.pick(TYPES);
  const keys = Object.keys(NODE_VALUES).sort();
  for (let i = 0, take = 1 + r.int(6); i < take; i += 1) {
    const key = keys[r.int(keys.length)] as string;
    if (key !== "id") node[key] = r.pick(NODE_VALUES[key] as readonly JsonValue[]);
  }
  if (r.chance(0.5) && !("goal" in node)) node["goal"] = "go";
  if (node["id"] === "" || node["id"] === null) delete node["id"];
  return node;
}

function randGraph(r: ReturnType<typeof rng>): JsonObject {
  const graph: Record<string, JsonValue> = {
    nodes: Array.from({ length: 1 + r.int(4) }, () => randNode(r)),
  };
  const keys = Object.keys(GRAPH_VALUES).sort();
  for (let i = 0, take = r.int(5); i < take; i += 1) {
    const key = keys[r.int(keys.length)] as string;
    graph[key] = r.pick(GRAPH_VALUES[key] as readonly JsonValue[]);
  }
  return graph;
}

/** Recursively key-sorted and compact, so one comparison settles both relations. */
function canonical(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(v).sort()) out[key] = canonical((v as Record<string, JsonValue>)[key] as JsonValue);
    return out;
  }
  return v;
}

const canonicalText = (doc: JsonObject): string => JSON.stringify(canonical(doc));

/** One JSONL line per document: the shape `validate-diff.ts --stdin-pairs` speaks. */
function doorVerdicts(docs: readonly string[], envDir: string): { ok: boolean; refused: boolean; pairs: string[]; warns: string[] }[] {
  const proc = spawnSync(process.execPath, [join(REPO, "parity", "validate-diff.ts"), "--stdin-pairs", "--env-dir", envDir],
    { cwd: REPO, input: docs.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28 });
  assert.equal(proc.status, 0, `the door's stdin-pairs side failed: ${String(proc.stderr).slice(-400)}`);
  const lines = proc.stdout.split("\n").filter((line) => line !== "");
  assert.equal(lines.length, docs.length, `the door answered ${String(lines.length)} of ${String(docs.length)} documents`);
  return lines.map((line) => {
    const row = JSON.parse(line) as { ok: boolean; refused: boolean; pairs: [string, string][]; warns: [string, string][] };
    return {
      ok: row.ok,
      refused: row.refused,
      pairs: row.pairs.map((p) => `${p[0]}\u0000${p[1]}`).sort(),
      warns: row.warns.map((p) => `${p[0]}\u0000${p[1]}`).sort(),
    };
  });
}

function agree(a: { ok: boolean; refused: boolean; pairs: string[]; warns: string[] }, b: typeof a): boolean {
  return a.ok === b.ok && a.refused === b.refused && a.pairs.join(",") === b.pairs.join(",") && a.warns.join(",") === b.warns.join(",");
}

/** The door in-process for the shrink predicate, where a spawn per evaluation would cost minutes. */
function verdictInProcess(doc: JsonObject, env: ValidateEnv): { ok: boolean; refused: boolean; pairs: string[]; warns: string[] } {
  let result: ReturnType<typeof validate> | null = null;
  try {
    result = validate(doc, env);
  } catch (error) {
    if (!(error instanceof DoorFault)) throw error;
  }
  const rows = (list: readonly { node: unknown; field: string }[]): string[] => list.map((e) =>
    `${e.node === null || e.node === undefined ? "" : typeof e.node === "string" ? e.node : JSON.stringify(e.node) ?? ""}\u0000${e.field}`).sort();
  if (result === null) return { ok: false, refused: true, pairs: [], warns: [] };
  return result.ok
    ? { ok: true, refused: false, pairs: [], warns: rows(result.warnings.filter((w) => typeof w !== "string") as readonly { node: unknown; field: string }[]) }
    : { ok: false, refused: false, pairs: rows(result.errors), warns: [] };
}

test(`validator relations over generated documents (${DEEP ? "20,000 docs" : "500 docs, PR tier"})`, () => {
  const count = DEEP ? 20_000 : 500;
  const r = rng(SEED);
  const docs = Array.from({ length: count }, () => randGraph(r));
  const envDir = mkdtempSync(join(tmpdir(), "weef-prop-validate-"));
  const texts = docs.map((doc) => JSON.stringify(doc));
  const canonTexts = docs.map(canonicalText);
  const ours = doorVerdicts(texts, envDir);
  const reSer = doorVerdicts(canonTexts, envDir);
  const env = corpusEnv({ argvStableRoots: [join(envDir, "stable_root")] });

  const splits: { index: number; doc: JsonObject; why: string }[] = [];
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i] as JsonObject;
    if (!agree(ours[i] as ReturnType<typeof doorVerdicts>[number], reSer[i] as ReturnType<typeof doorVerdicts>[number])) {
      splits.push({ index: i, doc, why: `key order / re-serialization changed the door's verdict (pairs ${ours[i]?.pairs.join(",")} vs ${reSer[i]?.pairs.join(",")})` });
    }
  }
  rmSync(envDir, { recursive: true, force: true });
  if (splits.length > 0) {
    const shrunk = splits.slice(0, 5).map((one) => {
      const stillSplits = (candidate: JsonObject): boolean => {
        const door = verdictInProcess(candidate, env);
        const canonicalDoor = verdictInProcess(JSON.parse(canonicalText(candidate)) as JsonObject, env);
        return !agree(door, canonicalDoor);
      };
      const result = shrinkDoc(one.doc, stillSplits);
      return `  ${one.why}\n  minimal document: ${canonicalText(result.doc)}`;
    });
    assert.fail(`${String(splits.length)} of ${String(count)} documents split a relation (seed ${String(SEED)}):\n${shrunk.join("\n")}`);
  }
  console.log(`prop-validate: ${String(count)} documents, relations agree (seed ${String(SEED)})`);
});

/** Keys the two doors answer differently, taken out before they are compared. */
const RULED_NODE_KEYS = [
  "rework",
  "fallback_models",
  "toolsets",
];
const RULED_GRAPH_KEY = "include";

function comparable(doc: JsonObject): JsonObject {
  const { [RULED_GRAPH_KEY]: _ruled, ...graph } = doc;
  const nodes = (doc["nodes"] as JsonObject[]).map((node) =>
    Object.fromEntries(Object.entries(node).filter(([key]) => !RULED_NODE_KEYS.includes(key))));
  return { ...graph, nodes };
}

const budgetRaw = Number(process.env.FUZZ_BUDGET_S ?? "");
const budgetS = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : 1200;

test("weef and hermes-workflows judge the same documents alike (deep: FUZZ_CASES documents, 3,000 by default)", { skip: deepWhy, timeout: (budgetS + 480) * 1000 + 60_000 }, () => {
  const cases = process.env.FUZZ_CASES ?? "3000";
  // The walk stops at its time budget and passes if the documents compared agree.
  const r = rng(SEED);
  const docs = Array.from({ length: Math.ceil(Number(cases) / 3) }, () => {
    const { graph } = gauntletCase(r.int(2 ** 32), 3 + r.int(18));
    return [randGraph(r), graph, mutateDoc(r, graph)];
  }).flat();
  const dir = mkdtempSync(join(tmpdir(), "weef-fuzz-"));
  const file = join(dir, "docs.jsonl");
  writeFileSync(file, docs.map((doc) => canonicalText(comparable(doc))).join("\n"));
  const proc = spawnSync("python3",
    [join(REPO, "parity", "gen", "fuzz_diff.py"), "--docs", file, "--jobs", "8", "--ref", ref, "--budget-s", String(budgetS)],
    // budget + one reference call (120 s) + the drain ceiling (300 s) + the tail of a kill.
    { cwd: REPO, encoding: "utf8", timeout: (budgetS + 480) * 1000 });
  rmSync(dir, { recursive: true, force: true });
  const tail = `${String(proc.stdout).split("\n").slice(-8).join("\n")}\n${String(proc.stderr).slice(-600)}`;
  assert.equal(proc.status, 0, `fuzz_diff.py exited ${String(proc.status)} (seed ${String(SEED)}):\n${tail}`);
  const summary = String(proc.stdout).split("\n").find((line) => line.startsWith("fuzz cases=")) ?? "";
  console.log(`prop-validate: ${summary} (seed ${String(SEED)}, reference ${ref})`);
  // The door refuses nearly all junk, so without this a generator that stopped making valid graphs would pass.
  const accepted = Number(/ accepted=(\d+) /u.exec(summary)?.[1]);
  const compared = Number(/ cases=(\d+) /u.exec(summary)?.[1]);
  assert.ok(accepted >= compared / 4, `the reference accepted ${String(accepted)} of ${String(compared)} documents`);
});
