// The launch door: what happens between validation and the run directory; what cannot be honored is
// refused with a named class, never silently accepted.
import { bakeDefaults } from "./grammar/bake.ts";
import { checkErrors, type GateProgram, type NodeCtx } from "./grammar/edges.ts";
import type { OwnerCaps, ValidateEnv } from "./grammar/env.ts";
import { graphCeilingRefusal, graphErrorAddress, graphErrorRow, unreadableJsonRefusal } from "./grammar/errors.ts";
import type { GraphError, GraphWarning } from "./grammar/errors.ts";
import { waitersOn } from "./grammar/graph-walk.ts";
import { beadCloseErrors } from "./grammar/rules-node.ts";
import { judge, routeNodes } from "./grammar/validate.ts";
import { filledEntries, operativeEntries, referKeys, renderOperative } from "./grammar/runrefs.ts";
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
  /** A `{run.KEY}` is left in the argv of a check: only a saved graph fills that, and only from its values. */
  | "unbound_run_ref"
  /** The `params` contract, with every violation in it, or the graph that it chose is not valid. */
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

/** What no value of a launch can repair in the graph that was chosen, and is said before one is asked for: a profile or model that
 *  is wrong as it is written, a `{run.KEY}` in a check that this launch never fills or in a path that leads to no program whatever it
 *  says, and a key that this harness does not serve. */
function beyondValues(graph: MutableJsonObject, env: ValidateEnv, every: LaunchArgs["everyText"], invalid: typeof graphInvalid): LaunchRefusal | null {
  const routed = routeNodes(structuredClone(graph), env, (_step, _field, text) => firstRunKey(text) !== null);
  if (!routed.ok) return graphInvalid(routed.errors);
  return checkRefusal(graph, env, (step) => fillsAll(step, every), invalid) ?? unservedKeys(graph, env) ?? reworkRefusal(graph);
}

/** What is wrong in the checks of a graph, whatever is given to a `{run.KEY}` of theirs that still `waits` for its value. */
function checkRefusal(graph: MutableJsonObject, env: ValidateEnv, waits: NodeCtx["waits"], invalid: typeof graphInvalid): LaunchRefusal | null {
  const unbound = unboundArgvRefs(graph, waits);
  if (unbound !== null) return unbound;
  const paths = nodesOf(graph).flatMap((node) => checkErrors(node, env));
  return paths.length > 0 ? invalid(some(paths)) : null;
}

/** What a launch may say. `name` overrides the graph's own; the two widths are refused when the graph
 *  already declares them; `runContext` is a map of bindings or a seed note. `everyText` fills a `{run.KEY}` also
 *  where a launch leaves it as its author wrote it, in an echo's `output`, a gate's `options` and `default_option` and a check's
 *  `until_argv`: `true` for a saved graph, or the ids of the saved steps of a graph that includes them. `guessedKeys` are the keys
 *  of `runContext` whose values a check made up for a graph that nobody gave any: they serve the choice of `where` and `by`, and
 *  each `{run.KEY}` of theirs stays as it is written, so that nothing made up is judged or named. */
export type LaunchArgs = {
  readonly name?: string;
  readonly concurrency?: number;
  readonly itemConcurrency?: number;
  readonly runContext?: JsonObject | string;
  readonly everyText?: true | readonly string[];
  readonly guessedKeys?: readonly string[];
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
  // A text that this launch fills says nothing yet, so what depends on it is judged once it is filled. A place that the fill leaves
  // open is not judged at all: it is for a value that nobody gave yet.
  const waits: NodeCtx["waits"] = (step, _field, text) => fillsAll(step, args.everyText) && firstRunKey(text) !== null;
  let open: ReadonlySet<string> = new Set();
  const isOpen: NodeCtx["waits"] = (step, field) => open.has(placeOf(step, field));
  const submitted = judge(input, env, { waits });
  if (!submitted.ok) return fail(graphInvalid(submitted.errors));
  // Each of the two readings of `judged`, `document` in the bytes it arrived in and `baked` with the defaults in it, is a
  // wire document and not the typed `Graph`, whose `when` AST would fingerprint wrong.
  const asRead: MutableJsonObject = structuredClone(submitted.document);
  // The graph as it stands after the last change, with its warnings: a node a `where` drops warns of nothing.
  let judged = submitted;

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
    const merged = judge(asRead, env, { waits });
    if (!merged.ok) return fail(graphInvalid(merged.errors));
    judged = merged;
  }

  const named = args.name ?? asRead["name"] ?? "workflow";
  if (!isStr(named) || named.trim() === "") {
    return fail(single("run_name", "run name must be a non-empty string", "name"));
  }

  const told: RunContextTold | undefined =
    args.runContext === undefined
      ? undefined
      : typeof args.runContext === "string"
        ? { kind: "seed", seed: args.runContext }
        : { kind: "map", map: args.runContext };
  let binding: RunContextTold | undefined = told;
  let stamped: Record<string, string> | undefined;

  const invalid = asRead["params"] === undefined ? graphInvalid : chosenInvalid;
  if (asRead["params"] !== undefined) {
    const seam = resolveParams(asRead, told, env, args);
    if ("refusal" in seam) return fail(seam.refusal);
    // The choice was made in the graph as it is written, so the defaults and presets are those of what was chosen.
    const patched = judge(seam.graph, env, { baked: seam.baked, waits });
    if (!patched.ok) return fail(invalid(patched.errors));
    judged = patched;
    binding = { kind: "map", map: seam.binding };
    stamped = seam.binding;
  }
  let concrete: MutableJsonObject = { ...structuredClone(judged.baked), name: named };
  const hopeless = beyondValues(concrete, env, args.everyText, invalid);
  if (hopeless !== null) return fail(hopeless);
  if (stamped === undefined) {
    const contract = obj(concrete["run_context"]) as MutableJsonObject | undefined;
    // Every text that is filled has a value, as the contract's own keys have, and one refusal names all that lack one.
    if (args.everyText !== undefined && !(contract !== undefined && told?.kind === "seed")) {
      const given = { ...obj(contract?.["defaults"]), ...(told?.kind === "map" ? told.map : {}) };
      const wanted = new Set([...filledKeys(concrete, args.everyText), ...arr(contract?.["required"]).filter(isStr)]);
      const missing = [...wanted].filter((key) => !Object.hasOwn(given, key)).sort();
      if (missing.length > 0) {
        return fail({
          errorType: "missing_run_context_keys",
          error: `run_context must bind non-empty string values for: ${missing.join(", ")}; refused before any write or spawn`,
          errors: some(missing.map((key) => ({ node: null, field: key, msg: `{run.${key}} has no value` }))),
        });
      }
    }
    if (contract !== undefined) {
      const filled = fillContract(contract, told);
      if ("refusal" in filled) return fail(filled.refusal);
      binding = filled.binding === undefined ? undefined : { kind: "map", map: filled.binding };
    }
  }

  if (args.everyText !== undefined) delete concrete["run_context"];
  if (binding !== undefined) {
    const bound = bindRunContext({ ...concrete, nodes: structuredClone(judged.document)["nodes"] ?? [] }, binding, args);
    if ("refusal" in bound) return fail(bound.refusal);
    ({ graph: concrete, open } = bound);
    if (args.everyText !== undefined) {
      // The rules hold for what the texts say now.
      const after = judge(concrete, env, { authored: false, baked: concrete, waits: isOpen });
      if (!after.ok) return fail(invalid(after.errors));
      judged = after;
    }
  }

  // Filling is behind us whether or not a binding came: a bead_close ref still standing was given no value.
  const closes = nodesOf(concrete).flatMap((n) => beadCloseErrors(n, isOpen));
  if (closes.length > 0) return fail(graphInvalid(some(closes)));

  // After filling, so a profile a run context names is judged by what it came out as.
  const routed = routeNodes(concrete, env, isOpen);
  if (!routed.ok) return fail(graphInvalid(routed.errors));

  const wrong = checkRefusal(concrete, env, isOpen, invalid);
  if (wrong !== null) return fail(wrong);

  const strings = submitted.warnings.filter((row): row is string => typeof row === "string");
  const rows = judged.warnings.filter((row): row is GraphWarning => typeof row !== "string");
  return {
    ok: true,
    warnings: [...strings, ...rows, ...keptRefs(concrete, args.everyText), ...cutWidths(concrete, env.caps)],
    graph: concrete,
    programs: judged.programs,
    bindings: stamped,
  };
}

/** How many places a warning names before it only counts the rest: an agent pays for what it reads. */
const NAMED = 30;

/** Says where a `{run.KEY}` stays in a `when`, in what a gate offers or in what an echo says, one warning for each reason. Whoever
 *  writes one there wants it filled, and nothing else would say that it is not: a `when` is only never met. */
function keptRefs(graph: MutableJsonObject, every: LaunchArgs["everyText"]): readonly GraphWarning[] {
  const kept = (textsOf: (node: MutableJsonObject) => readonly { readonly field: string; readonly text: string }[], why: string): readonly GraphWarning[] => {
    const places = nodesOf(graph).flatMap((node) => textsOf(node).flatMap(({ field, text }) => {
      const refs = new Set([...text.matchAll(RUN_REF)].flatMap(([ref, key = ""]) => RUN_KEY_OK.test(key) ? [ref] : []));
      return refs.size === 0 ? [] : [`${String(node["id"])}.${field} (${[...refs].join(", ")})`];
    }));
    const more = places.length - NAMED;
    return places.length === 0 ? []
      : [{ node: null, field: "run_ref", msg: `a {run.KEY} stays as it is written in ${places.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}: ${why}` }];
  };
  return [
    ...kept(({ when }) => isStr(when) ? [{ field: "when", text: when }] : [],
      "no graph fills a `when`. In a saved graph an option or a text output that it compares with has the value in it, so the two are never equal: compare with an option that has no value in it, or write the value in"),
    ...kept((node) => fillsAll(String(node["id"]), every) ? [] : operativeEntries(node).filter(({ role }) => role === "literal"),
      "only a saved graph has such a place filled, so save this graph and start the saved one, or write the value in"),
    ...kept(({ type, output }) => type === "echo" && output !== undefined && !isStr(output) ? [{ field: "output", text: JSON.stringify(output) }] : [],
      "an output is filled only where it is one text, so write the value in"),
  ];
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

/** `graph` is what was chosen as it is written, and `baked` the same with the defaults and presets of its steps in it. */
type Seam = { readonly graph: MutableJsonObject; readonly baked: MutableJsonObject; readonly binding: Record<string, string> } | { readonly refusal: LaunchRefusal };

/** The contract resolved into the effective binding and the seam-free graph, with EVERY violation in
 *  one refusal, in order: unknown keys, the declared ones, materialization, totality on the final graph. */
function resolveParams(graph: MutableJsonObject, told: RunContextTold | undefined, env: ValidateEnv, { everyText: every, guessedKeys = [] }: LaunchArgs): Seam {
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
  // A choice that is wrong says nothing of the steps, and one that nobody made nothing of those it would change: what the
  // harness refuses of them is no answer yet.
  const chose = violations.length === 0;
  const settled = kept.filter((n) => Object.keys(obj(n["by"]) ?? {}).every((slot) => Object.hasOwn(eff, slot)));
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

  const { params: _contract, ...rest } = graph;
  const concrete: MutableJsonObject = { ...rest, nodes: kept };
  const baked = (nodes: MutableJsonObject[]): MutableJsonObject => bakeDefaults({ ...rest, nodes });

  // The totality pass asks the owner of the `{run.KEY}` enumeration, over the MATERIALIZED graph: a
  // reference that lived only in an unchosen `by` case counts for nothing — which is the point.
  const finalRefs = referKeys(concrete);
  for (const slot of Object.keys(params).sort()) {
    const d = obj(params[slot]) ?? {};
    if (Object.hasOwn(eff, slot)) {
      if (!finalRefs.has(slot) && !(d["kind"] === "tune" && gateParams.has(slot)) && !guessedKeys.includes(slot)) {
        flag(slot, "value supplied but the launched graph never binds it (the where/by materialization removed its only reference) — a bound value must be built");
      }
    } else if (d["kind"] === "pin" && finalRefs.has(slot)) {
      flag(slot, "required pin is unbound — pin slots carry run content and are never defaulted");
    } else if (d["kind"] === "tune" && filledKeys(baked(kept), every).has(slot)) {
      flag(slot, "required tune is unbound, and it has no default");
    }
  }
  if (violations.length > 0) {
    return { refusal: (chose ? beyondValues(baked(settled), env, every, chosenInvalid) : null) ?? violationRefusal(violations) };
  }

  return { graph: concrete, baked: baked(kept), binding: eff };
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

/** `open` is where a `{run.KEY}` of a made-up value stays, for a launch to fill. One that a value brought is filled by none, so a
 *  place that has such a one is not open. */
type Bound = { readonly graph: MutableJsonObject; readonly open: ReadonlySet<string> } | { readonly refusal: LaunchRefusal };

const placeOf = (step: string, field: string): string => `${step} ${field}`;

const fillsAll = (step: string, every: LaunchArgs["everyText"]): boolean => every === true || (Array.isArray(every) && every.includes(step));

/** The keys of the texts that a launch with `every` fills. */
const filledKeys = (graph: JsonObject, every: LaunchArgs["everyText"]): Set<string> => new Set(nodesOf(graph).flatMap((node) =>
  filledEntries(node, fillsAll(String(node["id"]), every)).flatMap(({ text }) => [...text.matchAll(RUN_REF)].map(([, key = ""]) => key))));

/** A seed appends to every first-wave agent and may not leave a reference dangling; a map substitutes once over
 *  the surface its launch fills and never re-interpolates. `everyText` names the nodes whose every operative text a
 *  saved graph fills, besides the render surface every launch fills. The steps of `graph` come without its defaults: only with
 *  the values is it known which of them says the shared context itself. */
function bindRunContext(graph: MutableJsonObject, told: RunContextTold, { everyText: every, guessedKeys = [] }: LaunchArgs): Bound {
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
    const nodes = nodesOf(bakeDefaults(graph));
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
    return { graph: { ...graph, nodes: next }, open: new Set() };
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

  const known = Object.fromEntries(Object.entries(binding).filter(([key]) => !guessedKeys.includes(key)));
  const open = new Set<string>();
  const render = (text: string, fanout: boolean, place: string): string => {
    const used = new Set<string>();
    let left = 0;
    const out = text.replace(RUN_REF, (whole, key: string) => {
      if (!RUN_KEY_OK.test(key)) throw new BindingError(`run_context malformed reference ${pyRepr(whole)}`);
      const value = binding[key];
      if (value === undefined) throw new BindingError(`run_context missing key ${pyRepr(key)} for ${pyRepr(whole)}`);
      if (guessedKeys.includes(key)) {
        left += 1;
        return whole;
      }
      used.add(key);
      return value;
    });
    if (left > 0 && [...out.matchAll(RUN_REF)].length === left) open.add(place);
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
    const next = nodesOf(bakeDefaults(graph, known)).map((raw): JsonValue => {
      const step = String(raw["id"]);
      return renderOperative(raw, (text, fanout, field) => render(text, fanout, placeOf(step, field)), fillsAll(step, every));
    });
    return { graph: { ...graph, nodes: next }, open };
  } catch (failure) {
    if (failure instanceof BindingError) return bad(failure.message);
    throw failure;
  }
}

class BindingError extends Error {}

function firstRef(node: MutableJsonObject, role: "render" | "argv", skip: (field: string, text: string) => boolean = () => false): readonly [string, string] | null {
  for (const entry of operativeEntries(node)) {
    if (entry.role !== role || skip(entry.field, entry.text)) continue;
    const key = firstRunKey(entry.text);
    if (key !== null) return [entry.field, key];
  }
  return null;
}

/** A `{run.KEY}` that is still in an argv element, in a graph file or out of a value, would reach the machine as
 *  a literal token — refused naming the node and field. One that `waits` for its value is left alone. */
function unboundArgvRefs(graph: MutableJsonObject, waits: NodeCtx["waits"]): LaunchRefusal | null {
  const why = "run_context fills a check's argv only in a saved graph, and leaves a value that holds a reference as it is; "
    + "write the value into the argv element literally (or hand it to the probe through a file); "
    + "refused before any write or spawn";
  for (const node of nodesOf(graph)) {
    const id = String(node["id"]);
    const hit = firstRef(node, "argv", (field, text) => waits(id, field, text));
    if (hit === null) continue;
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

/** A fault of the graph that was chosen out of one with `params`: another choice may be without it. */
function chosenInvalid(errors: NonEmpty<GraphError>): LaunchRefusal {
  return {
    errorType: "params_contract",
    error: `params contract: materialized graph invalid — ${graphErrorRow(errors[0])}`,
    errors: some(errors.map((row) => ({ ...row, msg: `materialized graph invalid: ${row.msg}` }))),
  };
}

/** One row, one message: the refusals that name exactly one field and nothing else. */
function single(errorType: LaunchErrorType, error: string, field: string): LaunchRefusal {
  return { errorType, error, errors: some([{ node: null, field, msg: error }]) };
}
