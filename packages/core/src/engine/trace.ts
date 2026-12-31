// The published trace: the run's read model, not its state; a command prints it and the parity proof
// compares it byte for byte.
import { nodeId } from "../grammar/wire.ts";
import { toGraph } from "../grammar/parse.ts";
import { readView } from "./plan.ts";
import type { RunRecords, RunResult } from "./run-state.ts";
import { pruneStates } from "./release.ts";
import { fansOf, idsOf, MISSING, refNodeId, resolveRef } from "./resolve.ts";
import {
  budgetCapped, closerFromRead, closerText, closerVerdict, DEF_WIRE_KEY, exitRecordTraceFields,
  recordTraceFields, settledClean, wireName,
  type NodeRecord, type DriverCloser, type ReadStatus, type ReportedVerdict,
} from "./state.ts";
import { isJsonObject, type MutableJsonObject } from "../json.ts";
import type { Graph, JsonObject, JsonValue, Node, NodeId, Ref } from "../grammar/types.ts";

/** How a run is left: over, or parked at gates with the records it has so far. */
type Ending =
  | { readonly kind: "verdict"; readonly result: RunResult }
  | { readonly kind: "held"; readonly gates: readonly string[]; readonly records: RunRecords };

/** The published trace of a run that is over or held, from the graph as it is stored: another machine
 *  shows the same trace. */
export function traceOfEnding(stored: JsonObject, ending: Ending): MutableJsonObject {
  const graph = toGraph(stored);
  return ending.kind === "verdict"
    ? traceOf(graph, recordsMap(ending.result.records), ending.result.verdict, ending.result.closer)
    : traceOf(graph, recordsMap(ending.records), "held", { kind: "held", gates: ending.gates });
}

function recordsMap(records: RunRecords): Map<NodeId, NodeRecord> {
  const out = new Map<NodeId, NodeRecord>();
  for (const [id, record] of Object.entries(records)) if (record !== undefined) out.set(nodeId(id), record);
  return out;
}

const SERVED_KEYS = ["served_model", "served_provider"];

const without = (value: JsonValue, names: readonly string[]): JsonValue =>
  isJsonObject(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => !names.includes(key))) : value;

function withRows(value: JsonValue, key: string, change: (row: JsonValue, index: number) => JsonValue): JsonValue {
  const rows = isJsonObject(value) ? value[key] : undefined;
  return isJsonObject(value) && Array.isArray(rows) ? { ...value, [key]: rows.map(change) } : value;
}

export function printedOutputsOf(stored: JsonObject, records: RunRecords): ReadonlyMap<NodeId, JsonValue> {
  return printedOutputs(toGraph(stored), recordsMap(records));
}

/** Of what weef writes beside the output, the trace leaves out what a step cost and the route that
 *  served it; joins and fans hold copies, so those are read again from the printed outputs. */
function printedOutputs(graph: Graph, records: ReadonlyMap<NodeId, NodeRecord>): ReadonlyMap<NodeId, JsonValue> {
  const fans = fansOf(graph.nodes);
  const ids = idsOf(graph.nodes);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const printed = new Map<NodeId, JsonValue>();
  const print = (id: NodeId): void => {
    const [node, record] = [byId.get(id), records.get(id)];
    if (node === undefined || record?.output === undefined || printed.has(id)) return;
    printed.set(id, printedOf(node, record, record.output));
  };
  /** What a path reads now, or `stored` where it names one of the fields left out. */
  const copied = (ref: Ref, stored: JsonValue): JsonValue => {
    print(refNodeId(ref, ids));
    const copy = resolveRef(printed, ref, fans, ids);
    return copy === MISSING ? stored : copy;
  };
  const printedOf = (node: Node, { status }: NodeRecord, output: JsonValue): JsonValue => {
    if (node.type === "gate") return without(output, [DEF_WIRE_KEY, wireName("fpRuleVersion"), "attempt", "waited_s"]);
    if (node.type === "join" && status === "done" && isJsonObject(output)) {
      return Object.fromEntries(Object.entries(output).map(([label, value]) => [label, copied(node.keys[label] as Ref, value)]));
    }
    if (node.type !== "agent") return output;
    if (node.consolidate !== undefined) return withRows(output, "batches", (row) => without(row, SERVED_KEYS));
    if (node.fanout === undefined) return output;
    const source = node.fanout.items === undefined ? node.fanout.items_from : undefined;
    return withRows(output, "all_results", (stored, index) => {
      const row = without(stored, ["attempts", ...SERVED_KEYS]);
      if (source === undefined || !isJsonObject(row)) return row;
      return { ...row, item: copied(`${source}.${String(index)}` as Ref, row["item"] ?? null) };
    });
  };
  for (const { id } of graph.nodes) print(id);
  return printed;
}

function sorted(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, sorted(item)]));
}

/** The published trace's key names, in the order `traceOf` mints them; these bytes are the parity
 *  contract. */
const TRACE_WIRE_KEYS = {
  verdict: "verdict",
  runnerExit: "runner_exit",
  nodes: "nodes",
  skipped: "skipped",
  eventsOrder: "events_order",
  result: "result",
} as const;

/** Where each step stands by its record; the `on_exit` step is no part of it. */
export function statesOf(graph: Graph, records: ReadonlyMap<NodeId, NodeRecord>): { readonly nodes: readonly Node[]; readonly states: ReadonlyMap<NodeId, ReadStatus> } {
  const nodes = graph.nodes.filter((node) => node.id !== graph.on_exit);
  const states = new Map<NodeId, ReadStatus>(readView(nodes, records).states);
  pruneStates(nodes, states);
  return { nodes, states };
}

/** The ending that the records of a run justify, for one whose driver named none. */
export function closerOf(graph: Graph, records: ReadonlyMap<NodeId, NodeRecord>): DriverCloser {
  const { nodes, states } = statesOf(graph, records);
  return closerFromRead({
    capped: nodes.some((node) => budgetCapped(records.get(node.id))),
    failed: nodes.filter((node) => states.get(node.id) === "failed").map((node) => node.id),
    settledAll: nodes.every((node) => settledClean(states.get(node.id))),
  });
}

/** The trace: node states from the ONE read-model derivation, and `output`/`error_class`/`error` only
 *  from a record whose own status agrees with the published state. */
function traceOf(
  graph: Graph,
  records: ReadonlyMap<NodeId, NodeRecord>,
  verdict: ReportedVerdict,
  closer?: DriverCloser,
): MutableJsonObject {
  const { nodes, states } = statesOf(graph, records);

  const outputs = printedOutputs(graph, records);
  const row = (id: NodeId, fields: MutableJsonObject): JsonValue =>
    sorted("output" in fields ? { ...fields, output: outputs.get(id) ?? null } : fields);
  const entries: MutableJsonObject = {};
  const skipped: string[] = [];
  for (const node of nodes) {
    const status = states.get(node.id) as string;
    const record = records.get(node.id);
    const entry: MutableJsonObject = { status, type: node.type };
    if (record !== undefined && record.status === status) Object.assign(entry, recordTraceFields(record));
    if (status === "skipped") skipped.push(node.id);
    entries[node.id] = row(node.id, entry);
  }

  const exitId = graph.on_exit;
  if (exitId !== undefined) {
    const node = graph.nodes.find((candidate) => candidate.id === exitId);
    const record = records.get(exitId);
    const status = record?.status ?? "pending";
    const entry: MutableJsonObject = { type: node?.type ?? null, on_exit: true, status };
    if (record !== undefined) Object.assign(entry, exitRecordTraceFields(record, status));
    if (status === "skipped") skipped.push(exitId);
    entries[exitId] = row(exitId, entry);
  }

  const ending = closer ?? closerOf(graph, records);
  const trace: MutableJsonObject = {
    [TRACE_WIRE_KEYS.verdict]: closerVerdict(ending, verdict),
    [TRACE_WIRE_KEYS.runnerExit]: closerText(ending),
    [TRACE_WIRE_KEYS.nodes]: entries,
    [TRACE_WIRE_KEYS.skipped]: skipped.sort(),
    [TRACE_WIRE_KEYS.eventsOrder]: [],
  };
  const resultId = verdict === "held" || verdict === "pending" ? undefined : graph.result;
  if (resultId !== undefined && Object.hasOwn(entries, resultId)) {
    const entry = entries[resultId] as MutableJsonObject;
    trace[TRACE_WIRE_KEYS.result] = {
      node: resultId, status: entry["status"] as JsonValue, output: entry["output"] ?? null,
    };
  }
  return trace;
}
