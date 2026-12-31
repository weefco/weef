// The launch door: what happens between validation and the run directory; what cannot be honored is
// refused with a named class, never silently accepted.
import type { GateProgram } from "./grammar/edges.ts";
import type { OwnerCaps, ValidateEnv } from "./grammar/env.ts";
import { graphCeilingRefusal, graphErrorAddress, graphErrorRow, unreadableJsonRefusal } from "./grammar/errors.ts";
import type { GraphError, GraphWarning } from "./grammar/errors.ts";
import { waitersOn } from "./grammar/graph-walk.ts";
import { judge, routeNodes } from "./grammar/validate.ts";
import { operativeEntries, referKeys, renderOperative } from "./grammar/runrefs.ts";
import { pyList, pyRepr, type MutableJsonObject } from "./json.ts";
import { arr, isNum, isStr, obj } from "./grammar/wire.ts";
import { LANE_WIDTH_KEYS, RUN_KEY_OK, RUN_REF, firstRunKey, laneWidths } from "./grammar/laws.ts";
import type { LaneWidthKey } from "./grammar/laws.ts";
import { isJsonObject } from "./json.ts";
import type { JsonObject, JsonValue, NonEmpty } from "./grammar/types.ts";

const nodesOf = (graph: MutableJsonObject): MutableJsonObject[] => arr(graph["nodes"]).filter(isJsonObject);

/** The harness keys of a node: only the harness a run is driven on can give them a meaning, so a launch that
 *  accepted one it does not serve (`ValidateEnv.serves`) would be lying about having honored it. */
const HOST_BOUND_NODE_KEYS = ["bead_close", "display_title", "mode", "profile", "read_only", "repo", "toolsets"] as const;
/** Refused beside them and in words of its own: it is no harness key, weef just has one model per step. */
const FALLBACK_KEY = "fallback_models";

/** The crash cut-off cap of a launch that names none: enough for a killed machine's work to be picked
 *  up rather than given up on, small enough that a node which keeps dying ends visibly `crashed`. */
export const DEFAULT_RESTART_LIMIT = 3;

/** One refusal class per law the door enforces, so a caller can branch on the kind of NO. */
type LaunchErrorType =
  /** The graph file is too large or not JSON, so nothing in it was judged. */
  | "graph_unreadable"
  /** The graph — or the graph with the launch args merged into it — is not a wf/1 graph, or one of its steps, as
   *  `params` left it, names a model that is unknown or banned. */
  | "graph_invalid"
  /** The launch `name`, or the graph's, is not a non-empty string. */
  | "run_name"
  /** A lane width came from both the launch args and the graph key: one channel per key. */
  | "one_channel_per_key"
  /** A key validate accepts and weef does not serve: a harness key, or `fallback_models`. */
  | "host_bound_key"
  /** `rework` is grammar-legal and wf/1 is acyclic: the loop is not wired. */
  | "engine_loop_not_wired"
  /** A `{run.KEY}` survived the render in a surface it never touches: fixed argv. */
  | "unbound_run_ref"
  /** The `params` contract, with every violation in it. */
  | "params_contract"
  /** A seed (string) binding was handed a graph with a `run_context` contract. */
  | "run_context_contract_seed"
  /** The contract's required keys the launch left unbound. */
  | "missing_run_context_keys"
  /** The launch binding itself: shape, empty value, braces in fan-out, a seed with nothing to seed. */
  | "run_context_binding";

/** The door's NO: one shape for every refusal, so a caller prints one thing. */
export type LaunchRefusal = {
  // `node: null` is a graph-level row; for `params_contract` the node slot carries the key.
  readonly errorType: LaunchErrorType;
  readonly error: string;
  readonly errors: NonEmpty<GraphError>;
};

/** Success carries the bytes a run task stores and fingerprints, the files its gates' checks were judged to
 *  start, and the `params` binding of a graph with a contract. */
type LaunchResult =
  | {
      readonly ok: true;
      readonly graph: JsonObject;
      readonly programs: readonly GateProgram[];
      readonly bindings?: Readonly<Record<string, string>> | undefined;
      readonly warnings: readonly (string | GraphWarning)[];
    }
  | ({ readonly ok: false } & LaunchRefusal);

const fail = (refusal: LaunchRefusal): LaunchResult => ({ ok: false, ...refusal });

/** What a launch may say. `name` overrides the graph's own; the two widths are refused when the graph
 *  already declares them; `runContext` is a map of bindings or a seed note. */
export type LaunchArgs = {
  readonly name?: string;
  readonly concurrency?: number;
  readonly itemConcurrency?: number;
  readonly runContext?: JsonObject | string;
};

/** The value a graph file holds, for `open` to judge, or why the file is not read: more bytes than a graph may have, which
 *  is asked before the text is parsed, or no JSON. `name` is what a refusal calls the file. */
export function parseGraph(name: string, text: string): { readonly graph: unknown } | { readonly refused: LaunchRefusal } {
  const tooLarge = graphCeilingRefusal(name, Buffer.byteLength(text, "utf8"));
  if (tooLarge !== undefined) return { refused: single("graph_unreadable", tooLarge, "graph") };
  try {
    return { graph: JSON.parse(text) as unknown };
  } catch (error) {
    return { refused: single("graph_unreadable", unreadableJsonRefusal(name, error, text), "graph") };
  }
}

/** Turn the submitted graph into the graph that runs, plus its bindings; every `params` violation arrives
 *  in ONE refusal, not one per field. */
export function materialize(input: unknown, args: LaunchArgs, env: ValidateEnv): LaunchResult {
  const submitted = judge(input, env);
  if (!submitted.ok) return fail(graphInvalid(submitted.errors));
  // Two readings of the accepted document: `asRead` in the bytes it arrived in, `concrete` with the
  // defaults baked. Neither is the typed `Graph`, whose `when` AST would fingerprint wrong.
  const asRead: MutableJsonObject = structuredClone(submitted.document);
  let concrete: MutableJsonObject = structuredClone(submitted.baked);
  let { programs } = submitted;

  // The launch widths join the graph channel BEFORE the law runs, so the shape and cap law applies
  // unchanged. Co-declaring a key with the graph is refused, not silenced.
  const argWidths: Record<LaneWidthKey, number | undefined> = { concurrency: args.concurrency, item_concurrency: args.itemConcurrency };
  for (const key of LANE_WIDTH_KEYS) {
    const value = argWidths[key];
    if (value === undefined) continue;
    if (key in asRead) {
      return fail(single("one_channel_per_key", `run: ${key} declared both as a run arg and a graph key (one channel per key)`, key));
    }
    asRead[key] = value as JsonValue;
  }
  if (LANE_WIDTH_KEYS.some((key) => argWidths[key] !== undefined)) {
    // A merged width can break the graph (`concurrency: 0`); the graph law catches it and the answer
    // carries the bytes that law finished.
    const merged = judge(asRead, env);
    if (!merged.ok) return fail(graphInvalid(merged.errors));
    concrete = structuredClone(merged.baked);
    programs = merged.programs;
  }

  const named = args.name ?? concrete["name"] ?? "workflow";
  if (!isStr(named) || named.trim() === "") {
    return fail(single("run_name", "run name must be a non-empty string", "name"));
  }
  concrete["name"] = named;

  const told: RunContextTold | undefined =
    args.runContext === undefined
      ? undefined
      : typeof args.runContext === "string"
        ? { kind: "seed", seed: args.runContext }
        : { kind: "map", map: args.runContext };
  let binding: RunContextTold | undefined = told;
  let stamped: Record<string, string> | undefined;

  if (concrete["params"] !== undefined) {
    const seam = resolveParams(concrete, told);
    if ("refusal" in seam) return fail(seam.refusal);
    concrete = seam.graph;
    const patched = judge(concrete, env, { authored: false });
    if (!patched.ok) {
      return {
        ok: false,
        errorType: "params_contract",
        error: `params contract: materialized graph invalid — ${graphErrorRow(patched.errors[0])}`,
        errors: some(patched.errors.map((row) => ({ ...row, msg: `materialized graph invalid: ${row.msg}` }))),
      };
    }
    programs = patched.programs;
    binding = { kind: "map", map: seam.binding };
    stamped = seam.binding;
  } else if (concrete["run_context"] !== undefined) {
    const filled = fillContract(obj(concrete["run_context"]) as MutableJsonObject, told);
    if ("refusal" in filled) return fail(filled.refusal);
    binding = filled.binding === undefined ? undefined : { kind: "map", map: filled.binding };
  }

  const routed = routeNodes(concrete, env);
  if (!routed.ok) return fail(graphInvalid(routed.errors));

  if (binding !== undefined) {
    const bound = bindRunContext(concrete, binding);
    if ("refusal" in bound) return fail(bound.refusal);
    concrete = bound.graph;
  }

  for (const refusal of [unboundArgvRefs(concrete), unservedKeys(concrete, env), reworkRefusal(concrete)]) {
    if (refusal !== null) return fail(refusal);
  }

  return {
    ok: true,
    warnings: [...submitted.warnings, ...cutWidths(concrete, env.caps)],
    graph: concrete,
    programs,
    bindings: stamped,
  };
}

/** Says that the graph gets less than it asks for. Nothing else would: the run is only slower, and a fan-out that does not
 *  wait for every item leaves out more of them. */
function cutWidths(graph: JsonObject, caps: OwnerCaps): readonly GraphWarning[] {
  const { concurrency, item_concurrency: lanes } = laneWidths(graph, caps);
  const { concurrency: agents, item_concurrency: items } = graph;
  if (isNum(agents) && agents > concurrency) {
    return [{ node: null, field: "concurrency", msg: `${String(agents)} agents at once are asked for, and ${String(concurrency)} is the most here` }];
  }
  const most = Math.min(lanes, concurrency);
  if (!isNum(items) || items <= most) return [];
  const why = lanes < concurrency ? "is the most here" : "will be: an item counts as an agent, so `concurrency` holds for them too";
  return [{ node: null, field: "item_concurrency", msg: `${String(items)} items at once are asked for, and ${String(most)} ${why}` }];
}

/** What the door was told about the run context. A seed note rides the first-wave agents and renders
 *  `{run.*}` itself; a map is substituted into the text before the rules read it. */
type RunContextTold = { readonly kind: "seed"; readonly seed: string } | { readonly kind: "map"; readonly map: JsonObject };

type Seam = { readonly graph: MutableJsonObject; readonly binding: Record<string, string> } | { readonly refusal: LaunchRefusal };

/** The contract resolved into the effective binding and the seam-free graph, with EVERY violation in
 *  one refusal, in order: unknown keys, the declared ones, materialization, totality on the final graph. */
function resolveParams(graph: MutableJsonObject, told: RunContextTold | undefined): Seam {
  if (told?.kind === "seed") {
    return { refusal: violationRefusal([{ slot: "run_context", msg: "a seed (string) binding cannot satisfy a params contract — pass a map" }]) };
  }
  const params = obj(graph["params"]) ?? {};
  const binding: JsonObject = told?.map ?? {};
  const violations: { readonly slot: string; readonly msg: string }[] = [];
  const flag = (slot: string, msg: string): void => { violations.push({ slot, msg }); };

  const nodes = nodesOf(graph).map((n) => ({ ...n }));
  // A tune slot that drives `where`/`by` is consumed by the materialization itself; only a text ref
  // can orphan a value.
  const gateParams = new Set<string>();
  for (const n of nodes) {
    const where = obj(n["where"]);
    if (where !== undefined && isStr(where["param"])) gateParams.add(where["param"]);
    const by = obj(n["by"]);
    if (by !== undefined) for (const slot of Object.keys(by)) gateParams.add(slot);
  }

  // A null prototype, and `Object.hasOwn` at every membership test: a slot may be named `constructor`
  // or `__proto__`, where `k in params` says yes to a key the object never had.
  const eff: Record<string, string> = Object.create(null);
  for (const [slot, decl] of Object.entries(params)) {
    const d = obj(decl) ?? {};
    if (d["kind"] === "tune" && isStr(d["default"])) eff[slot] = d["default"];
  }
  for (const key of Object.keys(binding).filter((k) => !Object.hasOwn(params, k)).sort()) {
    flag(key, "unknown binding key — with a params block the contract is TOTAL (typo, or an undeclared slot)");
  }
  for (const key of Object.keys(binding).filter((k) => Object.hasOwn(params, k)).sort()) {
    const val = binding[key];
    const d = obj(params[key]) ?? {};
    if (!isStr(val) || val.trim() === "") {
      flag(key, "bound value must be a non-empty string");
      continue;
    }
    const domain = arr(d["domain"]).filter(isStr);
    if (d["kind"] === "tune" && !domain.includes(val)) {
      flag(key, `value ${pyRepr(val)} outside the domain ${pyList(domain)}`);
      continue;
    }
    eff[key] = val;
  }

  const removed = new Set<string>();
  for (const n of nodes) {
    const where = obj(n["where"]);
    if (where !== undefined && isStr(where["param"]) && !arr(where["in"]).includes(eff[where["param"]] as JsonValue)) {
      removed.add(String(n["id"]));
    }
  }
  for (;;) { // cascade prune: a child of a removed parent dies too
    let moved = false;
    for (const n of nodes) {
      if (removed.has(String(n["id"]))) continue;
      if (arr(n["after"]).some((p) => removed.has(String(p)))) {
        removed.add(String(n["id"]));
        moved = true;
      }
    }
    if (!moved) break;
  }
  const kept = nodes.filter((n) => !removed.has(String(n["id"])));
  if (kept.length === 0) {
    flag("*", "where gates removed every node — this binding launches an empty graph");
    return { refusal: violationRefusal(violations) };
  }
  for (const n of kept) {
    const by = obj(n["by"]);
    if (by !== undefined) {
      for (const slot of Object.keys(by).sort()) {
        const cases = obj(by[slot]);
        const patch = cases === undefined ? undefined : obj(cases[eff[slot] ?? ""]);
        // A shallow patch in sorted key order: two slots patching one key resolve as if the later
        // slot wrote last.
        if (patch !== undefined) for (const k of Object.keys(patch).sort()) n[k] = patch[k] as JsonValue;
      }
    }
    delete n["where"];
    delete n["by"];
  }

  // The totality pass asks the owner of the `{run.KEY}` enumeration, over the MATERIALIZED graph: a
  // reference that lived only in an unchosen `by` case counts for nothing — which is the point.
  const finalRefs = referKeys({ ...graph, nodes: kept });
  for (const slot of Object.keys(params).sort()) {
    const d = obj(params[slot]) ?? {};
    if (Object.hasOwn(eff, slot)) {
      if (!finalRefs.has(slot) && !(d["kind"] === "tune" && gateParams.has(slot))) {
        flag(slot, "value supplied but the launched graph never binds it (the where/by materialization removed its only reference) — a bound value must be built");
      }
    } else if (d["kind"] === "pin" && finalRefs.has(slot)) {
      flag(slot, "required pin is unbound — pin slots carry run content and are never defaulted");
    }
  }
  if (violations.length > 0) return { refusal: violationRefusal(violations) };

  const concrete: MutableJsonObject = { ...graph, nodes: kept };
  delete concrete["params"];
  return { graph: concrete, binding: eff };
}

function violationRefusal(violations: readonly { readonly slot: string; readonly msg: string }[]): LaunchRefusal {
  return {
    errorType: "params_contract",
    error: `params contract: ${violations.map((v) => `${v.slot}: ${v.msg}`).join("; ")}`,
    errors: some(violations.map((v) => ({ node: v.slot as GraphError["node"], field: "params", msg: v.msg }))),
  };
}

type Filled = { readonly binding: JsonObject | undefined } | { readonly refusal: LaunchRefusal };

/** Contract defaults fill only where the launch is silent; a seed cannot satisfy a contract,
 *  because contracts speak map. */
function fillContract(contract: MutableJsonObject, told: RunContextTold | undefined): Filled {
  if (told?.kind === "seed") {
    return { refusal: single("run_context_contract_seed", "run_context seed cannot satisfy a graph run_context contract — pass a map binding the contract's required keys", "run_context") };
  }
  const eff: MutableJsonObject = Object.assign(Object.create(null) as MutableJsonObject, obj(contract["defaults"]) ?? {});
  if (told?.kind === "map") Object.assign(eff, told.map);
  const missing = arr(contract["required"]).filter(isStr).filter((k) => !Object.hasOwn(eff, k));
  if (missing.length > 0) {
    return {
      refusal: {
        errorType: "missing_run_context_keys",
        error: `run_context contract: missing required key(s) ${pyList(missing)} — bind them in run_context or add contract defaults`,
        errors: some(missing.map((k) => ({ node: null, field: k, msg: "required by the run_context contract and left unbound" }))),
      },
    };
  }
  return { binding: Object.keys(eff).length > 0 ? eff : undefined };
}

type Bound = { readonly graph: MutableJsonObject } | { readonly refusal: LaunchRefusal };

/** A seed appends to every first-wave agent and may not leave a reference dangling; a map
 *  substitutes once over the render surface and never re-interpolates. */
function bindRunContext(graph: MutableJsonObject, told: RunContextTold): Bound {
  const nodes = nodesOf(graph);
  const bad = (msg: string): Bound => ({ refusal: single("run_context_binding", msg, "run_context") });

  if (told.kind === "seed") {
    const launch = told.seed;
    if (launch.trim() === "") return bad("run_context seed must be a non-empty string");
    let spelled: JsonValue | undefined;
    try {
      spelled = JSON.parse(launch) as JsonValue;
    } catch {
      spelled = undefined;
    }
    if (isJsonObject(spelled)) {
      return bad("run_context is a JSON-encoded map passed as a string: pass the map itself (a string is a seed and cannot replace {run.KEY} literals)");
    }
    for (const node of nodes) {
      const ref = firstRef(node, "render");
      if (ref !== null) {
        return bad(`run_context seed cannot bind node ${pyRepr(node["id"])} field ${pyRepr(ref[0])} reference {run.${ref[1]}}: a seed only appends to context — pass a map so the reference is substituted`);
      }
    }
    const agents = nodes.filter((n) => n["type"] === "agent").map((n) => String(n["id"]));
    const behindAgent = waitersOn(agents, nodes);
    let seeded = 0;
    const next = nodes.map((raw) => {
      const n: MutableJsonObject = { ...raw };
      if (n["type"] === "agent" && !behindAgent.has(String(n["id"]))) {
        const own = isStr(n["context"]) ? n["context"] : "";
        n["context"] = `${own !== "" ? `${own}\n\n` : ""}${launch}`;
        seeded += 1;
      }
      return n;
    });
    if (seeded === 0) return bad("run_context seed requires at least one first-wave agent");
    return { graph: { ...graph, nodes: next } };
  }

  const launch = told.map;
  if (Object.keys(launch).length === 0) {
    return bad("run_context must be a non-empty string or non-empty map of string bindings");
  }
  const binding: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(launch)) {
    if (!RUN_KEY_OK.test(key)) return bad(`run_context invalid key ${pyRepr(key)}: expected identifier`);
    if (!isStr(value) || value.trim() === "") return bad(`run_context[${pyRepr(key)}] must be a non-empty string`);
    binding[key] = value;
  }

  const render = (text: string, fanout: boolean): string => {
    const used = new Set<string>();
    const out = text.replace(RUN_REF, (whole, key: string) => {
      if (!RUN_KEY_OK.test(key)) throw new BindingError(`run_context malformed reference ${pyRepr(whole)}`);
      const value = binding[key];
      if (value === undefined) throw new BindingError(`run_context missing key ${pyRepr(key)} for ${pyRepr(whole)}`);
      used.add(key);
      return value;
    });
    if (fanout) {
      for (const key of used) {
        const value = binding[key] as string;
        if (value.includes("{") || value.includes("}")) {
          throw new BindingError(`run_context[${pyRepr(key)}] must not contain braces when bound into a fan-out goal — the runner re-interpolates fan-out goals per item`);
        }
      }
    }
    return out;
  };

  try {
    const next = nodes.map((raw): JsonValue => renderOperative(raw, render));
    return { graph: { ...graph, nodes: next } };
  } catch (failure) {
    if (failure instanceof BindingError) return bad(failure.message);
    throw failure;
  }
}

class BindingError extends Error {}

function firstRef(node: MutableJsonObject, role: "render" | "argv"): readonly [string, string] | null {
  for (const entry of operativeEntries(node)) {
    if (entry.role !== role) continue;
    const key = firstRunKey(entry.text);
    if (key !== null) return [entry.field, key];
  }
  return null;
}

/** The render never touches command argv, so a `{run.KEY}` left in a fixed argv element reaches the
 *  machine as a literal token — refused naming the node and field. */
function unboundArgvRefs(graph: MutableJsonObject): LaunchRefusal | null {
  const why = "run_context renders goals, contexts, questions and profile only, never command argv; "
    + "write the value into the argv element literally (or hand it to the probe through a file); "
    + "refused before any write or spawn";
  for (const node of nodesOf(graph)) {
    const hit = firstRef(node, "argv");
    if (hit === null) continue;
    const id = String(node["id"]);
    // The field label is the path with its index bracketed; the carrier is that label with the
    // trailing index stripped off.
    const carrier = hit[0].replace(/\[\d+\]$/, "");
    return {
      errorType: "unbound_run_ref",
      error: `run placeholder unbound: node ${pyRepr(id)} ${hit[0]} still references {run.${hit[1]}} — ${why}`,
      errors: some([{ node: id, field: carrier, msg: `unbound {run.${hit[1]}}` }]),
    };
  }
  return null;
}

/** The keys weef does not serve: one refusal naming every carrier, so an author fixes the graph once
 *  rather than one key per launch. */
function unservedKeys(graph: MutableJsonObject, { serves = {} }: ValidateEnv): LaunchRefusal | null {
  const rowsList: GraphError[] = [];
  if ("include" in graph) {
    rowsList.push({ node: null, field: "include", msg: "include resolves against a library root, and weef has none" });
  }
  for (const node of nodesOf(graph)) {
    for (const key of HOST_BOUND_NODE_KEYS) {
      if (key in node && !(key in serves)) {
        rowsList.push({ node: String(node["id"]), field: key, msg: `${key} is a harness key: weef does not serve it and will not ignore it` });
      }
    }
    if (node["type"] === "exec" && serves.exec !== true) {
      rowsList.push({ node: String(node["id"]), field: "type", msg: "an exec step runs a command on this machine, and this harness serves none" });
    }
    if (FALLBACK_KEY in node) {
      rowsList.push({ node: String(node["id"]), field: FALLBACK_KEY, msg: "weef never tries a second model: every attempt goes to the step's own, so this key would do nothing" });
    }
  }
  if (rowsList.length === 0) return null;
  rowsList.sort((a, b) => `${String(a.node)} ${a.field}`.localeCompare(`${String(b.node)} ${b.field}`));
  const clause = (rows: readonly GraphError[], why: string): string[] =>
    rows.length === 0 ? [] : [`${rows.map((r) => `${graphErrorAddress(r)}.${r.field}`).join(", ")} ${why}`];
  return {
    errorType: "host_bound_key",
    error: `refused at launch: ${[
      ...clause(rowsList.filter((r) => r.field !== FALLBACK_KEY && r.field !== "type"), "name a harness key weef does not serve"),
      ...clause(rowsList.filter((r) => r.field === "type"), "is exec, and this harness runs no commands"),
      ...clause(rowsList.filter((r) => r.field === FALLBACK_KEY), "name a second model, and weef never tries one"),
    ].join("; ")}`,
    errors: some(rowsList),
  };
}

function reworkRefusal(graph: MutableJsonObject): LaunchRefusal | null {
  const carriers = nodesOf(graph).filter((n) => "rework" in n).map((n) => String(n["id"])).sort();
  if (carriers.length === 0) return null;
  return {
    errorType: "engine_loop_not_wired",
    error: `rework: engine loop not yet wired — wf/1 is acyclic; node(s) ${pyList(carriers)} declare rework, which the grammar accepts and the launch refuses`,
    errors: some(carriers.map((id) => ({ node: id as GraphError["node"], field: "rework", msg: "wf/1 has no loop to run it on" }))),
  };
}

/** A refusal's rows as a non-empty tuple: an empty refusal is a bug, not a shape. */
function some(rows: readonly GraphError[]): NonEmpty<GraphError> {
  if (rows.length === 0) throw new TypeError("a launch refusal must name at least one row");
  const [first, ...rest] = rows;
  return [first as GraphError, ...rest];
}

function graphInvalid(errors: NonEmpty<GraphError>): LaunchRefusal {
  return { errorType: "graph_invalid", error: `graph invalid: ${graphErrorRow(errors[0])}`, errors };
}

/** One row, one message: the refusals that name exactly one field and nothing else. */
function single(errorType: LaunchErrorType, error: string, field: string): LaunchRefusal {
  return { errorType, error, errors: some([{ node: null, field, msg: error }]) };
}
