import { isJsonObject } from "../json.ts";
import { coerceSeatCap } from "./laws.ts";
import { DoorFault } from "./errors.ts";
import type { GraphError } from "./errors.ts";
import { AGENT_MODES, EXEC_PARSES, HARVEST_POLICIES, JOIN_WAITS, ON_FAIL_KEYWORDS, ON_SKIP, QUORUM_MODES, RETRY_MODES, ROUTE_VERIFIED_KEY, SCHEMA_KEYWORDS, SHAPES, WAKE_TIERS, WAIT_CHECK, WAIT_TIMER } from "./types.ts";
import type {
  AgentNode, BeadClose, Budget, ByMap, Consolidate, Defaults, DeclaredEffect, DeclaredEffects, EchoNode, ExecNode, Fanout,
  GateNode, Graph, JoinNode, JsonValue, JsonObject, LedgerRow, ModelPolicy, Node as GraphNode,
  NodeId, NonEmpty, OnFail, ParamDecl, Params, Provenance, Ref, ReplySchema, Retry, GraphRetry, RunContext,
  RunKey, Scheduling, ParamSeam, Toolsets, Wait, When, WhereGate,
} from "./types.ts";
import { parseWhen } from "./when.ts";
import { arr, isArr, isBool, isNum, isPyInt, isStr, nodeId, obj, runKey, type Dict } from "./wire.ts";

/** The graph document as submitted: the s12 envelope's inner `graph` when the submission really is a usable envelope, the
 * submission itself otherwise; a non-object is a verdict, not refused here. */
function submittedGraph(raw: unknown): {
  readonly document: unknown;
  /** The envelope's two halves, present only when the submission really was one (its warnings). */
  readonly envelope: { readonly graph: Dict; readonly meta: Dict } | undefined;
} {
  if (isJsonObject(raw) && isJsonObject(raw["graph"]) && !("nodes" in raw)) {
    const inner = obj(raw["graph"]);
    if (inner !== undefined && isArr(inner["nodes"]) && inner["nodes"].length > 0 && inner["nodes"].every(isJsonObject)) {
      return { document: inner, envelope: { graph: inner, meta: obj(raw["meta"]) ?? {} } };
    }
  }
  return { document: raw, envelope: undefined };
}

/** The boundary read; the two row lists are separate because structural and knob rows print BEFORE per-node normalization rows, and
 * the snapshot pins that order. */
type Parsed = {
  readonly document: Dict | undefined;
  readonly envelope: { readonly graph: Dict; readonly meta: Dict } | undefined;
  /** The nodes the rules walk: an unusable id replaced, a forged proof stripped, a bad `after` emptied; a non-object member is
   * carried through and named by the shared law. */
  readonly nodes: readonly JsonValue[];
  readonly fatal: readonly GraphError[];
  readonly nodeRows: readonly GraphError[];
};

/** Read the submission: what the bytes are, and no policy at all, so a rule family never re-asks the raw types. */
export function parse(raw: unknown): Parsed {
  const submitted = submittedGraph(raw);
  const graph = obj(submitted.document);
  if (graph === undefined) {
    return {
      document: undefined, envelope: submitted.envelope, nodes: [], nodeRows: [],
      fatal: [{ node: null, field: "graph", msg: "graph must be an object {name, nodes:[...]}" }],
    };
  }
  const nodes: JsonValue[] = [];
  const nodeRows: GraphError[] = [];
  if (isArr(graph["nodes"])) {
    graph["nodes"].forEach((node, index) => {
      if (!isJsonObject(node)) {
        // the shared validator names the first non-object itself
        nodes.push(node);
        return;
      }
      const item: Record<string, JsonValue> = { ...node };
      const nid = node["id"];
      if (isJsonObject(nid) || isArr(nid)) {
        nodeRows.push({ node: null, field: `nodes[${index}].id`, msg: "node id must be a string" });
        item["id"] = `__invalid_id_${index}__`;
      }
      if (node["type"] === "agent") {
        // A route proof is the door's to mint, never the author's to claim.
        delete item[ROUTE_VERIFIED_KEY];
        delete item["substrate_substituted"];
      }
      // An explicit `after: null` is a present non-list and gets the row, like `after: 5`; only an absent key is no deps.
      const deps = "after" in node ? node["after"] : [];
      if (!isArr(deps) || !deps.every(isStr)) {
        nodeRows.push({ node: isStr(nid) ? nodeId(nid) : null, field: "after", msg: "after must be a list of node id strings" });
        item["after"] = [];
      }
      nodes.push(item);
    });
  }
  return { document: graph, envelope: submitted.envelope, nodes, fatal: [], nodeRows };
}

/** A writable optional copy of a model type: what an accumulator may be, without a cast on the way out. */
type Mut<T> = { -readonly [K in keyof T]?: T[K] };

/** Prove a list non-empty — the only legal way to build the `NonEmpty` marker. No cast, no lie. */
export function nonEmpty<T>(items: readonly T[]): NonEmpty<T> | undefined {
  const [head, ...tail] = items;
  return head === undefined ? undefined : [head, ...tail];
}

function strList(v: JsonValue | undefined): string[] {
  return arr(v).filter(isStr);
}
function idList(v: JsonValue | undefined): NodeId[] {
  return strList(v).map(nodeId);
}
function boolOf(v: JsonValue | undefined): boolean | undefined {
  return isBool(v) ? v : undefined;
}
function numOf(v: JsonValue | undefined): number | undefined {
  return isNum(v) ? v : undefined;
}
function intOf(v: JsonValue | undefined): number | undefined {
  return isPyInt(v) ? v : undefined;
}
function text(v: JsonValue | undefined): string | undefined {
  return isStr(v) ? v : undefined;
}
function oneOf<T extends string>(v: JsonValue | undefined, set: readonly T[]): T | undefined {
  return typeof v === "string" && (set as readonly string[]).includes(v) ? (v as T) : undefined;
}
function branded<T>(brand: (s: string) => T, v: JsonValue | undefined): T | undefined {
  return isStr(v) ? brand(v) : undefined;
}
/** A `JsonValue` field kept as written: absent and null are the same thing to the model. */
function present(v: JsonValue | undefined): JsonValue | undefined {
  return v === null ? undefined : v;
}
/** A list the wire proved to hold only strings, copied so the model holds no alias of the document. */
function strArray(v: JsonValue | undefined): string[] | undefined {
  return isArr(v) && v.every(isStr) ? [...v] : undefined;
}
function nonEmptyStrs(v: JsonValue | undefined): NonEmpty<string> | undefined {
  return nonEmpty(strList(v));
}
/** The parsed `when`, or nothing: an expression the parser refused is the edge rules' row to report. */
function whenOf(v: JsonValue | undefined): When | undefined {
  if (!isStr(v)) return undefined;
  const parsed = parseWhen(v);
  return parsed.ok ? parsed.when : undefined;
}
function orderOnly(v: JsonValue | undefined): NodeId[] | undefined {
  const ids = idList(v);
  return ids.length === 0 ? undefined : ids;
}
/** One optional model field, from a value a reader proved; the key name is restated from the SAME argument, so key and type cannot
 * drift as a cast does. */
function opt<K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: V };
}

/** Every key of a model type and the reader that proves it out of a wire value; a key with no reader does not compile, and the
 * closed key sets below are these tables' own keys. */
type Readers<T> = { readonly [K in keyof T]-?: (v: JsonValue | undefined) => T[K] | undefined };

/** Read a dict key by key, in the table's order: a key whose reader proves nothing is left out rather than asserted in. */
function fields<T extends object>(readers: Readers<T>, d: Dict): Mut<T> {
  const out: Mut<T> = {};
  for (const key of Object.keys(readers) as (keyof T & string)[]) {
    const value = readers[key](d[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
/** One object block read key by key; undefined when the value is not an object at all. */
function block<T extends object>(v: JsonValue | undefined, readers: Readers<T>): T | undefined {
  const d = obj(v);
  return d === undefined ? undefined : fields(readers, d) as T;
}

const toBudget = (v: JsonValue | undefined) => block<Budget>(v, { tokens: numOf });
const toRetry = (v: JsonValue | undefined) => block<Retry>(v, { transient: intOf, bounded: intOf });

const GRAPH_RETRY: Readers<GraphRetry> = { mode: (v) => oneOf(v, RETRY_MODES), resume_floor_s: numOf };
export const GRAPH_RETRY_KEYS = Object.keys(GRAPH_RETRY);

const MODEL_POLICY: Readers<ModelPolicy> = { require_model: boolOf, forbidden_models: strArray };
export const MODEL_POLICY_KEYS = Object.keys(MODEL_POLICY);

const PROVENANCE: Readers<Provenance> = { owner: present, version: present, source: present, saved_at: present, source_digest: present };
export const PROVENANCE_KEYS = Object.keys(PROVENANCE);

/** The slice keeps exactly the closed keyword set, with the values as written: the harvester reads the schema the author wrote. */
const toSchema = (v: JsonValue | undefined) =>
  block<ReplySchema>(v, Object.fromEntries(SCHEMA_KEYWORDS.map((k) => [k, present])) as Readers<ReplySchema>);

function toConsolidate(v: JsonValue | undefined): Consolidate | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const from = branded(nodeId, d["from"]);
  return from === undefined ? undefined : { from, ...opt("batch", intOf(d["batch"])) };
}
function toWhere(v: JsonValue | undefined): WhereGate | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const param = branded(runKey, d["param"]);
  const choices = nonEmpty(strList(d["in"]));
  return param === undefined || choices === undefined ? undefined : { param, in: choices };
}
function toBeadClose(v: JsonValue | undefined): BeadClose | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const store = text(d["store"]);
  const id = text(d["id"]);
  if (store === undefined || id === undefined) return undefined;
  return { store, id, ...opt("actor", text(d["actor"])) };
}
function toRework(v: JsonValue | undefined): { to: NodeId; max_iters?: number } | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const to = branded(nodeId, d["to"]);
  return to === undefined ? undefined : { to, ...opt("max_iters", intOf(d["max_iters"])) };
}
function toRunContext(v: JsonValue | undefined): RunContext | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const out: Mut<RunContext> = {};
  const proved = strArray(d["required"]);
  const required = proved === undefined ? undefined : nonEmpty(proved.map((k) => runKey(k)));
  if (required !== undefined) out.required = required;
  const defaults = obj(d["defaults"]);
  if (defaults !== undefined) {
    const map: Partial<Record<RunKey, string>> = {};
    for (const [k, value] of Object.entries(defaults)) {
      const s = text(value);
      if (s !== undefined) map[runKey(k)] = s;
    }
    out.defaults = map;
  }
  return out;
}
/** `pin` carries no domain, so a `tune` with no usable domain is no declaration at all. */
function toParamDecl(raw: JsonValue | undefined): ParamDecl | undefined {
  const d = obj(raw);
  if (d === undefined) return undefined;
  const desc = text(d["desc"]);
  if (d["kind"] === "pin") return desc === undefined ? { kind: "pin" } : { kind: "pin", desc };
  const domain = nonEmpty(strList(d["domain"]));
  if (domain === undefined) return undefined;
  return { kind: "tune", domain, ...opt("desc", desc), ...opt("default", text(d["default"])) };
}
function toParams(v: JsonValue | undefined): Params | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const out: Record<string, ParamDecl> = {};
  for (const [slot, raw] of Object.entries(d)) {
    const decl = toParamDecl(raw);
    if (decl !== undefined) out[runKey(slot)] = decl;
  }
  return out;
}

const DEFAULTS: Readers<Defaults> = {
  schema: obj, timeout: numOf, max_turns: intOf, reasoning: text, provider: text, model: text, context: text,
  require_route: boolOf, fallback_models: nonEmptyStrs, retry: toRetry, after_partial: boolOf,
};
export const DEFAULTS_KEYS = Object.keys(DEFAULTS);

/** tune slot -> case -> patch. A patch is a wire object the materializer re-checks, so it stays verbatim. */
function toBy(v: JsonValue | undefined): ByMap | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const out: Record<string, Partial<Record<string, JsonObject>>> = {};
  for (const [slot, cases] of Object.entries(d)) {
    out[runKey(slot)] = Object.fromEntries(Object.entries(obj(cases) ?? {})
      .filter(([, patch]) => obj(patch) !== undefined)) as Partial<Record<string, JsonObject>>;
  }
  return out;
}

/** The `wait` block as the typed Wait; undefined when it names nothing the model can hold, which the gate rule's own rows already
 * refused. */
function toWait(v: JsonValue | undefined): Wait | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const waitS = numOf(d["wait_s"]);
  const argv = isArr(d["until_argv"]) && d["until_argv"].length > 0 && d["until_argv"].every((a) => isStr(a) && a !== "")
    ? nonEmpty(arr(d["until_argv"]).filter(isStr)) : undefined;
  if (argv === undefined) return waitS === undefined ? undefined : { kind: WAIT_TIMER, waitS };
  return { kind: WAIT_CHECK, untilArgv: argv, ...opt("waitS", waitS), ...opt("everyS", numOf(d["every_s"])), ...opt("timeoutS", numOf(d["timeout_s"])), ...opt("checkTimeoutS", numOf(d["check_timeout_s"])) };
}
function toLedgerRow(v: JsonValue): LedgerRow | undefined {
  if (isStr(v)) return v;
  const d = obj(v);
  if (d === undefined) return undefined;
  const source = text(d["source"]);
  if (source === undefined) return undefined;
  const art = obj(d["artifact"]);
  if (art === undefined) return source;
  const file = text(art["file"]);
  if (file === undefined) return source;
  return { source, artifact: { file, ...opt("sha256", text(art["sha256"])) } };
}

const FANOUT: Readers<Fanout> = {
  items: (v) => isArr(v) ? v : undefined, items_from: text, goal: text, schema: toSchema,
  quorum: numOf, quorum_drain_s: numOf, quorum_mode: (v) => oneOf(v, QUORUM_MODES),
  ledger: (v) => nonEmpty(arr(v).map(toLedgerRow).filter((r) => r !== undefined)),
};
export const FANOUT_KEYS = Object.keys(FANOUT);

function toDeclaredEffect(v: JsonValue): DeclaredEffect | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const file = text(d["file"]);
  if (file !== undefined) return { file, ...opt("sha256", text(d["sha256"])), ...opt("min_bytes", intOf(d["min_bytes"])) };
  const target = text(d["target"]);
  const readback = text(d["expected-readback"]);
  return target === undefined || readback === undefined ? undefined : { target, "expected-readback": readback };
}
function toDeclaredEffects(v: JsonValue | undefined): DeclaredEffects | undefined {
  if (!isArr(v)) return undefined;
  return nonEmpty(v.map(toDeclaredEffect).filter((e): e is DeclaredEffect => e !== undefined));
}
/** Dotted refs, or the single comma-free string the wire also allows for toolsets. */
function toToolsets(v: JsonValue | undefined): Toolsets | undefined {
  return isStr(v) ? v : nonEmpty(strList(v));
}
function toRefMap(v: JsonValue | undefined): Partial<Record<NodeId, NonEmpty<Ref>>> | undefined {
  const d = obj(v);
  if (d === undefined) return undefined;
  const out: Partial<Record<NodeId, NonEmpty<Ref>>> = {};
  for (const [head, refs] of Object.entries(d)) {
    const proved = isArr(refs) ? nonEmpty(strList(refs)) : undefined;
    if (proved === undefined) return undefined;
    out[nodeId(head)] = proved;
  }
  return out;
}
/** The keywords win over an agent that happens to be named `skip` or `abort`. */
function toOnFail(v: JsonValue | undefined): OnFail | undefined {
  return oneOf(v, ON_FAIL_KEYWORDS) ?? branded(nodeId, v);
}

function toJoinKeys(v: JsonValue | undefined): JoinNode["keys"] {
  const keys: Record<string, Ref> = {};
  for (const [label, ref] of Object.entries(obj(v) ?? {})) if (isStr(ref)) keys[label] = ref;
  return keys;
}

/** Read by `toNode` itself, on every kind. */
const HEAD_KEYS = ["id", "type", "after"] as const satisfies readonly (keyof GraphNode)[];
type HeadKey = (typeof HEAD_KEYS)[number];
/** The engine's own stamps: legal on an agent, stripped by `parse`, so no reader takes one from an author. */
const STAMP_KEYS = [ROUTE_VERIFIED_KEY, "substrate_substituted"] as const satisfies readonly (keyof AgentNode)[];

/** What a node of kind `N` has beside the keys every kind, or both agent and gate, share. */
type OwnKeys<N> = Omit<N, HeadKey | (typeof STAMP_KEYS)[number] | keyof Scheduling | keyof ParamSeam>;

const SCHEDULING: Readers<Scheduling> = {
  when: whenOf, on_skip: (v) => oneOf(v, ON_SKIP), requires: toRefMap, after_partial: boolOf, order_only: orderOnly,
  suite_proof: boolOf, alternate_validation: (v) => branded(nodeId, v), skip_ok: boolOf,
};
const PARAM_SEAM: Readers<ParamSeam> = { where: toWhere, by: toBy };
const AGENT: Readers<OwnKeys<AgentNode>> = {
  inputs: nonEmptyStrs, goal: text, context: text, model: text, provider: text, toolsets: toToolsets,
  tier: present, shape: (v) => oneOf(v, SHAPES), repo: text, profile: text,
  max_turns: intOf, timeout: numOf, max_api_calls: intOf, max_input_tokens: intOf, budget: toBudget,
  reasoning: text, schema: toSchema, fanout: (v) => block(v, FANOUT), consolidate: toConsolidate,
  fallback_models: nonEmptyStrs, harvest_policy: (v) => oneOf(v, HARVEST_POLICIES), retry: toRetry,
  rework: toRework, on_fail: toOnFail, wake_tier: (v) => oneOf(v, WAKE_TIERS), resume_hint: boolOf,
  require_route: boolOf, publishes: boolOf, effects: toDeclaredEffects, bead_close: toBeadClose,
  display_title: text, read_only: boolOf, mode: (v) => oneOf(v, AGENT_MODES),
};
const GATE: Readers<OwnKeys<GateNode>> = {
  question: text, options: nonEmptyStrs, context: text, default_option: text, hold_timeout: numOf,
  wake_tier: (v) => oneOf(v, WAKE_TIERS), wait: toWait,
};
const ECHO: Readers<OwnKeys<EchoNode>> = { output: present, publishes: boolOf, effects: toDeclaredEffects, bead_close: toBeadClose };
const EXEC: Readers<OwnKeys<ExecNode>> = {
  argv: nonEmptyStrs, cwd: text, timeout: numOf, stdin: text, parse: (v) => oneOf(v, EXEC_PARSES), read_file: text,
  expect_exit: (v) => nonEmpty(arr(v).filter(isPyInt)), env: nonEmptyStrs,
};
const JOIN: Readers<OwnKeys<JoinNode> & Pick<Scheduling, "after_partial" | "order_only">> = {
  keys: toJoinKeys, wait: (v) => oneOf(v, JOIN_WAITS), after_partial: SCHEDULING.after_partial, order_only: SCHEDULING.order_only,
};

export const AGENT_KEYS = [...HEAD_KEYS, ...STAMP_KEYS, ...Object.keys({ ...SCHEDULING, ...PARAM_SEAM, ...AGENT })];
export const GATE_KEYS = [...HEAD_KEYS, ...Object.keys({ ...SCHEDULING, ...PARAM_SEAM, ...GATE })];
export const ECHO_KEYS = [...HEAD_KEYS, ...Object.keys({ ...PARAM_SEAM, ...ECHO })];
export const EXEC_KEYS = [...HEAD_KEYS, ...Object.keys(EXEC)];
export const JOIN_KEYS = [...HEAD_KEYS, ...Object.keys(JOIN)];

function toNode(n: Dict): GraphNode | null {
  const id = text(n["id"]);
  if (id === undefined) return null;
  const head = { id: nodeId(id), ...opt("after", isArr(n["after"]) ? idList(n["after"]) : undefined) };
  const paramSeam = fields(PARAM_SEAM, n);
  const kind = n["type"];

  if (kind === "agent") {
    return { ...head, ...fields(SCHEDULING, n), ...paramSeam, type: "agent", ...fields(AGENT, n) };
  }
  if (kind === "gate") {
    return { ...head, ...fields(SCHEDULING, n), ...paramSeam, type: "gate", ...fields(GATE, n) };
  }
  if (kind === "echo") {
    return { ...head, ...paramSeam, type: "echo", ...fields(ECHO, n) };
  }
  if (kind === "exec") {
    const argv = nonEmptyStrs(n["argv"]);
    return argv === undefined ? null : { ...head, type: "exec", ...fields(EXEC, n), argv };
  }
  if (kind === "join") {
    return { ...head, type: "join", keys: {}, ...fields(JOIN, n) };
  }
  return null;
}

/** `max_seats` is coerced rather than read: a numeric string is accepted and clamped to the legal range. */
const GRAPH: Readers<Omit<Graph, "nodes">> = {
  name: text, description: text, grammar: (v) => v === "wf/1" ? v : undefined,
  concurrency: intOf, item_concurrency: intOf, budget: toBudget,
  max_seats: (v) => v === undefined || v === null ? undefined : coerceSeatCap(v), requires_plugin: text,
  result: (v) => branded(nodeId, v), on_exit: (v) => branded(nodeId, v),
  model_policy: (v) => block(v, MODEL_POLICY), provenance: (v) => block(v, PROVENANCE), run_context: toRunContext,
  params: toParams, include: present, defaults: (v) => block(v, DEFAULTS), retry: (v) => block(v, GRAPH_RETRY),
  wake_tier: (v) => oneOf(v, WAKE_TIERS),
};
export const GRAPH_KEYS = ["nodes", ...Object.keys(GRAPH)];
/** Every key that the graph or a step of some type has. One of them in the wrong place is no typo, so no near key is guessed for it. */
export const PLACED_KEYS: ReadonlySet<string> = new Set([...GRAPH_KEYS, ...AGENT_KEYS, ...GATE_KEYS, ...ECHO_KEYS, ...JOIN_KEYS, ...EXEC_KEYS]);

/** A graph is frozen by the door before it is stored, so the typed form of one object is kept and asked for again. */
const typed = new WeakMap<Dict, Graph>();

/** The typed graph. A document reaches here only after every rule family returned no rows, so its node
 *  list is provably non-empty; the only path to the throw is a caller that skipped the rules. */
export function toGraph(normalized: Dict): Graph {
  const known = typed.get(normalized);
  if (known !== undefined) return known;
  const nodes: GraphNode[] = [];
  for (const n of arr(normalized["nodes"])) {
    if (!isJsonObject(n)) continue;
    const node = toNode(n);
    if (node !== null) nodes.push(node);
  }
  const proved = nonEmpty(nodes);
  if (proved === undefined) {
    throw new DoorFault("parse: toGraph ran on a document with no typed nodes; the rule families must run first");
  }
  const graph: Graph = { ...fields(GRAPH, normalized), nodes: proved };
  typed.set(normalized, graph);
  return graph;
}