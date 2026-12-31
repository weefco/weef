// The partial-death law, replayed against recorded reference data in `parity/oracle/partial-law.json`:
// a present but blank declared status blocks, and the tail is the capture's `## Remaining` block.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { REF_COMMIT } from "../../../parity/reference.ts";
import {
  releasedPartials, unmetPartial, unmetRequires, type Outputs,
} from "../src/engine/release.ts";
import { FP_RULE_VERSION } from "../src/engine/fingerprint.ts";
import { type NodeRecord, type ReadStatus } from "../src/engine/state.ts";
import { isJsonObject } from "../src/json.ts";
import { ladderVerdict, simulate, typedGraph, type Script } from "./support/simulate.ts";
import { diffTrace, IGNORED_KEYS } from "./support/trace-diff.ts";
import type { Graph, JsonObject, JsonValue, Node, NodeId } from "../src/grammar/types.ts";

const asNodeId = (id: string): NodeId => id as NodeId;
const PRODUCER: NodeId = asNodeId("p");
const CONSUMER: NodeId = asNodeId("c");
const BLANK_EFP = "0000000000000000";

type OracleAxes = { readonly shape: string[]; readonly lanes: string[]; readonly remaining: string[];
  readonly declared: string[]; readonly error_class: string[]; readonly consumer: string[] };
type RecordedCase = {
  readonly verdict: string;
  readonly runner_exit: string | null;
  readonly process_exit: number;
  readonly stdout: string;
  readonly nodes: Record<string, Record<string, JsonValue>>;
  readonly substrate: Record<string, JsonValue>;
};
type Oracle = { readonly ref_commit: string; readonly axes: OracleAxes; readonly rows: string[];
  readonly run_cases: Record<string, RecordedCase> };

const ORACLE = JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "parity", "oracle", "partial-law.json"),
  "utf8")) as Oracle;


/** The row's producer: the authored node plus the record its death committed; `RECORD_WIRE_KEYS` in
 *  src/engine/state.ts maps the reference's snake_case keys to the internal camelCase record. */
function producerCase(axes: Row): { readonly node: Node; readonly record: NodeRecord } {
  const declared = axes.declared === "absent" ? undefined
    : axes.declared === "null" ? null
      : axes.declared === "empty" ? "" : axes.declared === "spaces" ? "  " : axes.declared;
  return {
    node: {
      id: PRODUCER, type: "agent", goal: "g",
      ...(axes.shape === "unset" ? {} : { shape: axes.shape as "recon" }),
      ...(axes.lane === "repo" ? { repo: "o/r" } : {}),
      ...(axes.lane === "publishes" ? { publishes: true } : {}),
    } as unknown as Node,
    record: {
      status: "partial", output: { v: 1 }, efp: BLANK_EFP, fpRuleVersion: FP_RULE_VERSION,
      ...(axes.errorClass === "none" ? {} : { errorClass: axes.errorClass }),
      ...(axes.tail === "absent" ? {} : { remaining: axes.tail === "[]" ? [] : ["x"] }),
      ...(declared === undefined ? {} : { harvest: { declaredStatus: declared } }),
    } as unknown as NodeRecord,
  };
}

/** One consumer edge, with the outputs and harvest provenance its `requires` law reads. */
function consumerCase(name: string): { readonly node: Node; readonly outputs: Outputs;
  readonly provenance: Map<NodeId, boolean> } {
  const after = { id: CONSUMER, type: "agent", goal: "g", after: [PRODUCER] };
  const edges: Readonly<Record<string, [Record<string, JsonValue>, Record<string, JsonValue>, boolean]>> = {
    "after": [{}, {}, false],
    "after_partial": [{ after_partial: true }, {}, false],
    "order_only": [{ order_only: [PRODUCER] }, {}, false],
    "requires-harvested": [{ requires: { p: ["v"] } }, { p: { v: 1 } }, true],
    "requires-committed": [{ requires: { p: ["v"] } }, { p: { v: 1 } }, false],
    "requires-null": [{ requires: { p: ["v"] } }, { p: { v: null } }, false],
    "requires-absent": [{ requires: { p: ["v"] } }, {}, false],
    "requires-two-paths": [{ requires: { p: ["v", "miss"] } }, { p: { v: 1 } }, false],
    "join-terminal": [{ type: "join", keys: { k: "p.v" } }, {}, false],
    "join-any": [{ type: "join", keys: { k: "p.v" }, wait: "any" }, {}, false],
  };
  const row = edges[name];
  assert.ok(row !== undefined, `the oracle names a consumer edge this file does not build: '${name}'`);
  const [extra, outputs, harvested] = row;
  const isJoin = extra["type"] === "join";
  return {
    node: { ...(isJoin ? { id: CONSUMER, after: [PRODUCER] } : after), ...extra } as unknown as Node,
    outputs: new Map<NodeId, JsonValue>(Object.entries(outputs).map(([id, v]) => [asNodeId(id), v])),
    provenance: new Map<NodeId, boolean>(harvested ? [[PRODUCER, true]] : []),
  };
}

type Row = { readonly shape: string; readonly lane: string; readonly tail: string;
  readonly declared: string; readonly errorClass: string; readonly consumer: string };

/** Walk the oracle's rows in grid order; the running index is the row's address in the file. */
function* gridRows(): Generator<{ readonly axes: Row; readonly want: string; readonly index: number }> {
  const A = ORACLE.axes;
  let index = 0;
  for (const shape of A.shape) {
    for (const lane of A.lanes) {
      for (const tail of A.remaining) {
        for (const declared of A.declared) {
          for (const errorClass of A.error_class) {
            for (const consumer of A.consumer) {
              yield { axes: { shape, lane, tail, declared, errorClass, consumer },
                want: ORACLE.rows[index] ?? "", index };
              index += 1;
            }
          }
        }
      }
    }
  }
}

/** weef's answer for one row, in the oracle's own encoding. */
function weefRow(axes: Row): string {
  const { node, record } = producerCase(axes);
  const consumer = consumerCase(axes.consumer);
  const states = new Map<NodeId, ReadStatus>([[PRODUCER, "partial"], [CONSUMER, "pending"]]);
  const released = releasedPartials([node, consumer.node], states,
    new Map<NodeId, NodeRecord>([[PRODUCER, record]]));
  const unmet = unmetPartial(consumer.node, states, released);
  const missing = unmetRequires(consumer.node, consumer.outputs, consumer.provenance, new Set());
  return [released.has(PRODUCER) ? "1" : "0",
    unmet.length === 0 ? "-" : [...unmet].sort().join(";"),
    missing.length === 0 ? "-" : missing.join(";")].join(",");
}

const label = (axes: Row): string =>
  `${axes.shape}|${axes.lane}|${axes.tail}|${axes.declared}|${axes.errorClass}`;

test("the oracle is the pinned reference and covers the whole cross product", () => {
  assert.equal(ORACLE.ref_commit, REF_COMMIT, "the grid came from another reference commit");
  const A = ORACLE.axes;
  const size = A.shape.length * A.lanes.length * A.remaining.length * A.declared.length
    * A.error_class.length * A.consumer.length;
  assert.equal(ORACLE.rows.length, size, `expected ${String(size)} rows, saw ${String(ORACLE.rows.length)}`);
  const width = A.consumer.length;
  const blocks = [];
  for (let start = 0; start < ORACLE.rows.length; start += width) {
    const block = ORACLE.rows.slice(start, start + width).map((row) => row[0]);
    if (new Set(block).size !== 1) blocks.push(String(start / width));
  }
  assert.deepEqual(blocks, [],
    "a producer releases or it does not, for every consumer edge at once — the release bit depends "
    + "on the producer alone, and these producer cells answered differently across their edges");
  assert.ok(ORACLE.rows.some((row) => row.startsWith("1,")),
    "nothing in the grid releases: the oracle cannot have exercised the carve-out at all");
});

test("weef's release trio answers every row of the grid as the reference did", () => {
  const problems: string[] = [];
  for (const { axes, want, index } of gridRows()) {
    const got = weefRow(axes);
    if (got !== want) problems.push(`row ${String(index)} (${label(axes)}, ${axes.consumer}): got ${got}, reference ${want}`);
  }
  assert.deepEqual(problems, [], "the release law moved off the reference");
});

// The guard needs both an agent and `partial`; either alone would admit a consumer riding a plain
// edge over a partial that declared no release.
test("the release is an agent's answer-only claim held in `partial`: type and state both bind", () => {
  const emptyTail = new Map<NodeId, NodeRecord>([[PRODUCER, {
    status: "partial", output: { v: 1 }, efp: BLANK_EFP, fpRuleVersion: FP_RULE_VERSION, remaining: [],
  } as unknown as NodeRecord]]);
  const states = new Map<NodeId, ReadStatus>([[PRODUCER, "partial"], [CONSUMER, "pending"]]);
  const consumer = consumerCase("after");
  // Declaring answer-only work is an agent's act, so a `partial` gate is not the exception.
  const gate = { id: PRODUCER, type: "gate", question: "q", shape: "recon" } as unknown as Node;
  const releasedGate = releasedPartials([gate, consumer.node], states, emptyTail);
  assert.equal(releasedGate.has(PRODUCER), false,
    "a non-agent held `partial` joined the release set: the exception is an agent's declaration");
  assert.deepEqual(unmetPartial(consumer.node, states, releasedGate), [PRODUCER],
    "a plain after-edge rode a partial gate, which declares nothing and releases nothing");
  // The exception opens a plain edge over `partial` only, so a producer in any other state stays out.
  const agent = producerCase({ shape: "recon", lane: "none", tail: "[]", declared: "absent",
    errorClass: "none", consumer: "after" }).node;
  for (const state of ["done", "failed", "blocked", "skipped", "pending"] as readonly ReadStatus[]) {
    assert.equal(releasedPartials([agent], new Map<NodeId, ReadStatus>([[PRODUCER, state]]), emptyTail)
      .has(PRODUCER), false, `a recon producer reading '${state}' joined the release set`);
  }
});

// Only a graph in memory can hold this shape; without the guard the loop walks `undefined`.
test("a `requires` entry with no path list declares no precondition and stops nothing else", () => {
  const node = {
    id: CONSUMER, type: "agent", goal: "g", after: [PRODUCER],
    requires: { [PRODUCER]: undefined, q: ["v"] },
  } as unknown as Node;
  const outputs = new Map<NodeId, JsonValue>([[asNodeId("q"), { v: null }]]);
  const provenance = new Map<NodeId, boolean>([[PRODUCER, true]]);
  assert.deepEqual(unmetRequires(node, outputs, provenance, new Set()), ["q.v"],
    "an entry with no paths was read as a path list, or earned a harvest row nothing declares");
});


const ARTIFACT = "landed";
const DIED = { exit: 1, stderr: "died after the answer" } as const;
const died = (answer: JsonValue): JsonObject => ({ answer, ...DIED });

/** The graph and tape behind each recorded case. */
function twoNode(agents: Record<string, JsonValue>, nodes: Record<string, JsonObject> = {}): {
  readonly graph: JsonObject; readonly script: JsonObject } {
  const pair: readonly (readonly [string, JsonObject])[] = [
    ["p", { goal: "do it" }], ["d", { goal: "after", after: ["p"] }],
  ];
  return {
    graph: {
      name: "law", result: "d",
      nodes: pair.map(([id, base]) => ({ id, type: "agent", ...base, ...(nodes[id] ?? {}) })),
    },
    script: { agents, node_timeout: 20 },
  };
}

const CASE_SOURCES: Readonly<Record<string, { readonly graph: JsonObject; readonly script: JsonObject }>> = {
  "owner-empty-answer-no-schema": twoNode(
    { p: { answer: {}, files: { "artifact.txt": ARTIFACT } }, d: { answer: { n: "d" } } }),
  "owner-partial-verdict-exit-code": twoNode(
    { p: { answer: { v: 1 }, exit: 1, files: { "artifact.txt": ARTIFACT } }, d: { answer: { n: "d" } } },
    { d: { after: ["p"], after_partial: true } }),
  "shape-releases-empty-tail": twoNode(
    { p: died({ n: "p", remaining: [] }), d: { answer: { n: "d" } } }, { p: { shape: "recon" } }),
  "shape-blocks-declared-tail": twoNode(
    { p: { ...DIED, reply: "Work is staged.\n\n## Remaining\n- push the branch\n\n```json\n{\"n\": \"p\"}\n```\n" },
      d: { answer: { n: "d" } } }, { p: { shape: "recon" } }),
  "shape-blocks-json-tail": twoNode(
    { p: died({ n: "p", remaining: ["x"] }), d: { answer: { n: "d" } } }, { p: { shape: "recon" } }),
  "build-shape-blocks": twoNode(
    { p: died({ n: "p" }), d: { answer: { n: "d" } } }, { p: { shape: "build" } }),
  "declared-status-blocks": twoNode(
    { p: died({ n: "p", remaining: [], status: "blocked" }), d: { answer: { n: "d" } } },
    { p: { shape: "recon" } }),
  "declared-status-key-only": twoNode(
    { p: died({ n: "p", remaining: [], declared_status: "blocked" }), d: { answer: { n: "d" } } },
    { p: { shape: "recon" } }),
  "requires-over-released-partial": twoNode(
    { p: died({ n: "p", remaining: [] }), d: { answer: { n: "d" } } },
    { p: { shape: "recon" }, d: { requires: { p: ["n"] } } }),
  "cap-death-after-artifact": twoNode(
    { p: { files: { "artifact.txt": ARTIFACT }, exit: 1, stderr: "cut off before the emit" },
      d: { answer: { n: "d" } } }, { p: { effects: [{ file: "artifact.txt", min_bytes: 1 }] } }),
};

/** The recorded case projected to this file's fields; `process_exit`, `stdout` and `substrate` stay out. */
function projection(want: RecordedCase): JsonValue {
  return { verdict: want.verdict, runner_exit: want.runner_exit, nodes: want.nodes };
}

/** The four fields the release law decides per node, plus the run's verdict and sentence; `type`,
 *  `skipped`, `result` and the event log stay out. */
function factsOf(trace: JsonValue): Record<string, JsonValue> {
  assert.ok(isJsonObject(trace), "a trace is a document");
  const { events_order: _events, skipped: _skipped, result: _result, ...rest } = trace;
  const rows = isJsonObject(rest["nodes"]) ? rest["nodes"] : {};
  return { ...rest, nodes: Object.fromEntries(Object.entries(rows).map(([id, row]) => [id,
    isJsonObject(row) ? Object.fromEntries(Object.entries(row).filter(([key]) =>
      ["status", "error_class", "error", "output"].includes(key))) : row])) };
}

function recorded(name: string): RecordedCase {
  const row = ORACLE.run_cases[name];
  assert.ok(row !== undefined, `the oracle recorded no case named '${name}'`);
  return row;
}

/** What weef commits for a graph and tape the reference already ran, through the pure simulator. */
function replay(name: string): Record<string, JsonValue> {
  const source = CASE_SOURCES[name];
  assert.ok(source !== undefined, `the oracle recorded a case this file cannot replay: ${name}`);
  const loaded = typedGraph(source.graph);
  const simulated = simulate({ name, graph: loaded.graph as Graph, wire: loaded.wire,
    script: source.script as Script, trace: {} });
  // The run must end with a verdict; a hang here is a hang in the test.
  assert.ok(["done", "failed", "partial"].includes(String(simulated.trace.verdict)),
    `${name}: the run ended with no verdict at all`);
  return factsOf(simulated.trace);
}

/** The law each recorded case pins, in the words a reader of a failure needs. */
const RECORDS: Readonly<Record<string, string>> = {
  "owner-empty-answer-no-schema": "p done on a 2-byte envelope, d done, the run done",
  "owner-partial-verdict-exit-code": "p partial, d done over the opt-in, the run done",
  "shape-releases-empty-tail": "p partial, d done on the producer-declared release, the run done",
  "shape-blocks-declared-tail": "p partial, d failed precondition: a prose tail is a real tail",
  "shape-blocks-json-tail": "p partial, d done: a `remaining` array inside the answer is not a tail",
  "build-shape-blocks": "p partial, d failed precondition: a build lane is never released",
  "declared-status-blocks": "p partial, d failed precondition: BLOCKED is not a commit to release over",
  "declared-status-key-only": "p partial, d done: the reference reads the answer key `status` only",
  "requires-over-released-partial": "p partial and released; d still fails `requires` on the harvest",
  "cap-death-after-artifact": "p failed with its artifact on disk, d never spawned, the run failed",
};

test("every recorded reference run replays through weef with the statuses it recorded", () => {
  const problems: string[] = [];
  for (const name of Object.keys(ORACLE.run_cases).sort()) {
    const differs = diffTrace(replay(name), factsOf(projection(recorded(name))),
      { ignore: new Set<string>([...IGNORED_KEYS, "result", "skipped"]) });
    if (differs.length > 0) problems.push(`${name}, the reference: ${RECORDS[name] ?? "?"}\n    ${differs.join("\n    ")}`);
  }
  assert.deepEqual(problems, [], "the release law moved off the reference");
});


const ANSWERS: readonly (readonly [string, JsonValue | undefined, Record<string, JsonValue>])[] = [
  ["absent", undefined, {}],
  ["fenced", { v: 1 }, {}],
  ["declared", { v: 1, status: "blocked", remaining: ["x"] }, {}],
  ["empty", {}, {}],
  ["non-object", [1, 2], {}],
  ["workdir", { v: 1 }, { harvestSource: "workdir" }],
];

const DEATHS: readonly (readonly [string, Record<string, JsonValue> | undefined, Record<string, JsonValue>])[] = [
  ["none", undefined, {}],
  ["wall", { kind: "wall", declaredS: 60 }, {}],
  ["exit1", { kind: "exit", code: 1, capture: "boom" }, {}],
  ["exit3-declined", { kind: "exit", code: 3, capture: "```json\n{\"v\":\"x\"}\n```" },
    { declinedFenceIssues: ["must restore required property 'v'"] }],
  ["exit1-ladder-spent", { kind: "exit", code: 1, capture: "Connection error." }, { retrySpent: true }],
  ["turn-limit", { kind: "turn-limit", turns: 12 }, {}],
  ["model-error", { kind: "model-error", detail: "Connection error." }, {}],
  ["interrupted", { kind: "interrupted", detail: "SIGTERM" }, {}],
  ["rejected", { kind: "rejected", issues: ["missing v"] }, {}],
  ["unparseable", { kind: "unparseable", error: "no json fence found" }, {}],
  ["ceiling", { kind: "ceiling", ceiling: "max_api_calls", declared: 4, observed: 5 }, {}],
  ["no-answer", { kind: "no-answer" }, {}],
];

function ladder(death: Record<string, JsonValue> | undefined, answer: JsonValue | undefined,
  extra: Record<string, JsonValue>): Record<string, JsonValue> {
  return ladderVerdict({
    ...(answer === undefined ? {} : { answer }),
    ...(death === undefined ? {} : { death }),
    ...extra,
  } as never) as unknown as Record<string, JsonValue>;
}

/** The whole grid, one row per cell: `death answer status class output tail error`; the first row is
 *  the no-death `answer` death, the only non-`done` cell of that block. */
const LADDER_TABLE = `
none absent failed answer no-output no-tail cause
none fenced done - {"v":1} no-tail -
none declared done - {"v":1,"status":"blocked","remaining":["x"]} no-tail -
none empty done - {} no-tail -
none non-object done - no-output no-tail -
none workdir done - {"v":1} no-tail -
wall absent failed timeout no-output no-tail cause
wall fenced partial timeout {"v":1} [] cause
wall declared partial timeout {"v":1,"status":"blocked","remaining":["x"]} [] cause
wall empty partial timeout {} [] cause
wall non-object partial timeout no-output [] cause
wall workdir partial timeout {"v":1} [] cause
exit1 absent failed unknown no-output no-tail cause
exit1 fenced partial unknown {"v":1} [] cause
exit1 declared partial unknown {"v":1,"status":"blocked","remaining":["x"]} [] cause
exit1 empty partial unknown {} [] cause
exit1 non-object partial unknown no-output [] cause
exit1 workdir partial unknown {"v":1} [] cause
exit3-declined absent failed answer_schema_invalid no-output no-tail cause
exit3-declined fenced partial unknown {"v":1} [] cause
exit3-declined declared partial unknown {"v":1,"status":"blocked","remaining":["x"]} [] cause
exit3-declined empty partial unknown {} [] cause
exit3-declined non-object partial unknown no-output [] cause
exit3-declined workdir partial unknown {"v":1} [] cause
exit1-ladder-spent absent failed transport_exhausted no-output no-tail cause
exit1-ladder-spent fenced partial transport {"v":1} [] cause
exit1-ladder-spent declared partial transport {"v":1,"status":"blocked","remaining":["x"]} [] cause
exit1-ladder-spent empty partial transport {} [] cause
exit1-ladder-spent non-object partial transport no-output [] cause
exit1-ladder-spent workdir partial transport {"v":1} [] cause
turn-limit absent failed cap_exhausted no-output no-tail cause
turn-limit fenced partial cap_exhausted {"v":1} [] cause
turn-limit declared partial cap_exhausted {"v":1,"status":"blocked","remaining":["x"]} [] cause
turn-limit empty partial cap_exhausted {} [] cause
turn-limit non-object partial cap_exhausted no-output [] cause
turn-limit workdir partial cap_exhausted {"v":1} [] cause
model-error absent failed transport no-output no-tail cause
model-error fenced partial transport {"v":1} [] cause
model-error declared partial transport {"v":1,"status":"blocked","remaining":["x"]} [] cause
model-error empty partial transport {} [] cause
model-error non-object partial transport no-output [] cause
model-error workdir partial transport {"v":1} [] cause
interrupted absent failed crashed no-output no-tail cause
interrupted fenced partial crashed {"v":1} [] cause
interrupted declared partial crashed {"v":1,"status":"blocked","remaining":["x"]} [] cause
interrupted empty partial crashed {} [] cause
interrupted non-object partial crashed no-output [] cause
interrupted workdir partial crashed {"v":1} [] cause
rejected absent failed schema no-output no-tail cause
rejected fenced failed schema {"v":1} no-tail cause
rejected declared failed schema {"v":1,"status":"blocked","remaining":["x"]} no-tail cause
rejected empty failed schema {} no-tail cause
rejected non-object failed schema no-output no-tail cause
rejected workdir failed schema {"v":1} no-tail cause
unparseable absent failed schema null no-tail cause
unparseable fenced failed schema {"v":1} no-tail cause
unparseable declared failed schema {"v":1,"status":"blocked","remaining":["x"]} no-tail cause
unparseable empty failed schema {} no-tail cause
unparseable non-object failed schema [1,2] no-tail cause
unparseable workdir failed schema {"v":1} no-tail cause
ceiling absent failed ceiling_exceeded no-output no-tail cause
ceiling fenced failed ceiling_exceeded no-output no-tail cause
ceiling declared failed ceiling_exceeded no-output no-tail cause
ceiling empty failed ceiling_exceeded no-output no-tail cause
ceiling non-object failed ceiling_exceeded no-output no-tail cause
ceiling workdir failed ceiling_exceeded no-output no-tail cause
no-answer absent failed answer no-output no-tail cause
no-answer fenced failed answer no-output no-tail cause
no-answer declared failed answer no-output no-tail cause
no-answer empty failed answer no-output no-tail cause
no-answer non-object failed answer no-output no-tail cause
no-answer workdir failed answer no-output no-tail cause`.trim();

function ladderTable(): string {
  const rows: string[] = [];
  for (const [deathName, death, extra] of DEATHS) {
    for (const [answerName, answer, answerExtra] of ANSWERS) {
      const row = ladder(death, answer, { ...extra, ...answerExtra });
      rows.push([deathName, answerName, String(row["status"]), String(row["errorClass"] ?? "-"),
        row["output"] === undefined ? "no-output" : JSON.stringify(row["output"]),
        row["remaining"] === undefined ? "no-tail" : JSON.stringify(row["remaining"]), row["error"] ? "cause" : "-"].join(" "));
    }
  }
  return rows.join("\n");
}

test("the verdict ladder's whole grid is the recorded one", () => {
  assert.equal(ladderTable(), LADDER_TABLE.replace(/^ | $/gm, ""),
    "the ladder moved: a cell is pinned in the table above, so name the ruling before the fix");
});

// The tail is the capture's `## Remaining` block, never the answer's `remaining` key; an adopted
// answer file's steps fold in after the capture's.
test("the tail is the capture's declared block: never the answer's key, and the adopted file's too", () => {
  const block = "Work is staged.\n\n## Remaining\n- push the branch\n- open the PR\n\n"
    + "```json\n{\"n\": \"p\"}\n```\n";
  const owed = ["push the branch", "open the PR"];
  const died = (capture: string): Record<string, JsonValue> =>
    ({ kind: "exit", code: 1, capture });
  assert.deepEqual(ladder(died(block), { n: "p" }, {})["remaining"], owed,
    "the declared block is the tail, and the fence after it ends the block");
  assert.deepEqual(ladder(died("Work is staged."), { n: "p" }, {})["remaining"], [],
    "no block, no tail");
  // The answer's `remaining` key neither mints a tail nor launders a declared one.
  assert.deepEqual(ladder(died("```json\n{\"n\": \"p\", \"remaining\": [\"x\"]}\n```"),
    { n: "p", remaining: ["x"] }, {})["remaining"], [],
    "a JSON tail inside the answer is not the tail the release law reads");
  assert.deepEqual(ladder(died(block), { n: "p", remaining: [] }, {})["remaining"], owed,
    "nor does an empty one launder a declared block away");
  // A wall death has no dead round to splice, so its capture arrives on the outcome.
  assert.deepEqual(ladder({ kind: "wall", declaredS: 60 }, { n: "p" }, { capture: block })["remaining"],
    owed, "a capture the wall read declares the same tail");
  // A work-dir adoption folds the file's steps in after the capture's, deduped and in order.
  assert.deepEqual(ladder(died(block), { n: "p" },
    { harvestSource: "workdir", answerFile: "## remaining:\n* push the branch\n* file the report\n" })["remaining"],
    [...owed, "file the report"], "the adopted file's steps join the capture's, deduped and in order");
  // The declared form is a heading at any depth with or without a colon; a bold-only marker is not
  // one, and the next heading ends the block.
  assert.deepEqual(ladder(died("**Remaining**\n- nothing\n"), { n: "p" }, {})["remaining"], [],
    "a bold-only marker is not the declared form");
  assert.deepEqual(ladder(died("## Remaining\n- one\n## Next\n- two\n"), { n: "p" }, {})["remaining"],
    ["one"], "the next heading ends the block");
  // Only the answer key `status` declares; `declared_status` is invisible and a falsy declaration
  // normalizes away at the writer.
  assert.deepEqual(ladder(died("x"), { n: "p", status: "blocked" }, {})["harvest"],
    { declaredStatus: "blocked" }, "the answer key `status` is the declaration");
  assert.deepEqual(ladder(died("x"), { n: "p", declared_status: "blocked" }, {})["harvest"],
    { declaredStatus: null }, "the answer key `declared_status` is not a declaration");
  assert.deepEqual(ladder(died("x"), { n: "p", status: "" }, {})["harvest"],
    { declaredStatus: null }, "a falsy declaration normalizes away at the writer");
});

/** The death sentences byte for byte, part of the parity surface `test/run-parity.test.ts` compares;
 *  the `exit1` rows are the pinned reference's own words. */
const PROSE: readonly (readonly [string, JsonValue | undefined, Record<string, JsonValue>, string])[] = [
  ["exit1", { v: 1 }, {}, "child exited rc=1 (answer harvested from stdout)"],
  ["exit1", undefined, {}, "child exited rc=1: boom"],
  ["exit1", { v: 1 }, { harvestSource: "workdir" }, "child exited rc=1 (answer harvested from workdir)"],
  ["exit1", undefined, { declinedFenceIssues: ["bad"] }, "child exited rc=1: answer_schema_invalid — "
    + "the capture carries a fenced json answer that parses but fails the node schema (bad); "
    + "verdict: boom"],
  ["model-error", { v: 1 }, {}, "model error: Connection error. (answer harvested from stdout)"],
  ["model-error", undefined, {}, "model error: Connection error."],
  ["turn-limit", { v: 1 }, {}, "child died at the turn cap after 12 turns (answer harvested from stdout)"],
  ["turn-limit", undefined, {}, "child died at the turn cap after 12 turns"],
  ["interrupted", { v: 1 }, {}, "child interrupted (answer harvested from stdout)"],
  ["interrupted", undefined, {}, "child interrupted: SIGTERM"],
  // The wall sentence names where its answer came from, whether or not there was one.
  ["wall", { v: 1 }, {}, "timeout after 60s (declared 60s, died at effective 60s; "
    + "answer harvested from stdout before the kill)"],
  ["wall", undefined, {}, "timeout after 60s (declared 60s, died at effective 60s)"],
  ["no-answer", undefined, {}, "no fenced json answer from the child"],
];

test("the death sentence names the harvest, or says there was none — never both", () => {
  for (const [kind, answer, extra, want] of PROSE) {
    const death = DEATHS.find((row) => row[0] === kind)?.[1];
    assert.ok(death !== undefined, `${kind} is no longer in the death table`);
    assert.equal(ladder(death, answer, extra)["error"], want,
      `${kind} x ${JSON.stringify(answer)} ${JSON.stringify(extra)}`);
  }
  // One row is pinned to the reference by a recorded run, so this table is a recording.
  assert.equal(ORACLE.run_cases["owner-partial-verdict-exit-code"]?.["nodes"]?.["p"]?.["error"],
    "child exited rc=1 (answer harvested from stdout)",
    "the recorded reference row moved: the want prose above is now a transcription of it");
});
