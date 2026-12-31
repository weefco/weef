import type { JsonValue } from "./types.ts";
import { isJsonObject, pyList, pyRepr, pyStr } from "../json.ts";
import type { ValidateEnv } from "./env.ts";
import type { GraphError } from "./errors.ts";
import { afterIds } from "./graph-walk.ts";
import { BUDGET_KEY, CONCURRENCY_CAP, LANE_WIDTH_KEYS, RUN_KEY_OK, budgetShapeErrors, capBoundErrors, fallbackModelErrors, providerErrors, reasoningLevelError, retryBlockErrors, schemaCheck, seatCapError, versionTuple, wakeTierError } from "./laws.ts";
import { readRef } from "./refs.ts";
import { referKeys } from "./runrefs.ts";
import { AGENT_KEYS, DEFAULTS_KEYS, ECHO_KEYS, EXEC_KEYS, GATE_KEYS, GRAPH_KEYS, GRAPH_RETRY_KEYS, JOIN_KEYS, MODEL_POLICY_KEYS, PLACED_KEYS, PROVENANCE_KEYS } from "./parse.ts";
import { PARAM_KEYS, RETRY_MODES, RUN_CONTEXT_KEYS, WHERE_KEYS } from "./types.ts";
import { outPathRefs } from "./when.ts";
import { arr, blank, isArr, isBool, isNum, isPyInt, isStr, jsonList, obj, keysNotIn, sortedOf, strOrEmpty, wrongKey } from "./wire.ts";
import type { Dict } from "./wire.ts";

function resultErrors(graph: Dict): GraphError[] {
  if (!("result" in graph)) return [];
  const rid = graph["result"];
  const byid = new Map<string, Dict>();
  for (const n of arr(graph["nodes"]).filter(isJsonObject)) if (isStr(n["id"])) byid.set(n["id"], n);
  if (!isStr(rid) || !byid.has(rid)) return [{ node: null, field: "result", msg: `result ${pyRepr(rid)} must name an existing node id` }];
  if (byid.get(rid)?.["type"] === "gate") return [{ node: null, field: "result", msg: `result ${pyRepr(rid)} is a gate; name the agent, echo or join node whose output is the verdict` }];
  return [];
}

// The six surfaces a dependency can hide in; a seventh surface learned nowhere under-refuses.
function dependencyHeads(node: Dict, ids: ReadonlySet<string>): string[] {
  const heads: string[] = [...afterIds(node)];
  const req = obj(node["requires"]);
  if (req !== undefined) heads.push(...Object.keys(req));
  if (isArr(node["inputs"])) heads.push(...node["inputs"].map((r) => readRef(pyStr(r), ids).head));
  const fo = obj(node["fanout"]);
  if (fo !== undefined) heads.push(readRef(pyStr(fo["items_from"] ?? ""), ids).head);
  for (const tok of outPathRefs(isStr(node["when"]) ? node["when"] : "")) if (tok.dotted) heads.push(readRef([tok.head, ...tok.path].join("."), ids).head);
  const onFail = node["on_fail"];
  if (isStr(onFail)) heads.push(onFail);
  return heads;
}

function onExitErrors(graph: Dict): GraphError[] {
  if (!("on_exit" in graph)) return [];
  const ref = graph["on_exit"];
  const nodes = arr(graph["nodes"]).filter(isJsonObject);
  const target = nodes.find((n) => n["id"] === ref);
  const errs: GraphError[] = [];
  const E = (msg: string): void => { errs.push({ node: null, field: "on_exit", msg }); };
  if (!isStr(ref) || ref.trim() === "") E("on_exit must be a non-empty agent node id");
  else if (target === undefined || target["type"] !== "agent") E(`on_exit ${pyRepr(ref)} must name an existing agent node`);
  else if ("fanout" in target) E("on_exit must name a single agent, not a fan-out");
  if (isStr(ref)) {
    if (graph["result"] === ref) E("on_exit cannot also be the ordinary run result");
    const ids = new Set(nodes.flatMap((n) => (isStr(n["id"]) ? [n["id"]] : [])));
    for (const n of nodes) {
      if (n["id"] !== ref && dependencyHeads(n, ids).includes(ref)) {
        E(`ordinary node ${pyRepr(n["id"] ?? null)} cannot depend on on_exit ${pyRepr(ref)}`);
      }
    }
  }
  return errs;
}



function modelNamesValid(names: JsonValue | undefined): boolean {
  return isArr(names) && names.every((n) => isStr(n) && n.trim() !== "");
}

function distinctStrings(v: JsonValue | undefined): v is string[] {
  return isArr(v) && v.length > 0 && v.every((x) => isStr(x) && x.trim() !== "") && new Set(v as string[]).size === (v as string[]).length;
}

function modelPolicyShapeErrors(policy: JsonValue | undefined): GraphError[] {
  const rows: GraphError[] = [];
  const E = (field: string, msg: string): void => { rows.push({ node: null, field, msg }); };
  if (!isJsonObject(policy)) return [{ node: null, field: "model_policy", msg: "model_policy must be an object" }];
  for (const key of keysNotIn(policy, MODEL_POLICY_KEYS)) E(`model_policy.${key}`, "unknown policy key");
  if ("require_model" in policy && !isBool(policy["require_model"])) E("model_policy.require_model", "require_model must be boolean");
  if ("forbidden_models" in policy && !modelNamesValid(policy["forbidden_models"])) E("model_policy.forbidden_models", "forbidden_models must be a list of non-empty strings");
  return rows;
}

function runContextContractErrors(graph: Dict): GraphError[] {
  if (!("run_context" in graph)) return [];
  const c = graph["run_context"];
  const errs: GraphError[] = [];
  const E = (field: string, msg: string): void => { errs.push({ node: null, field, msg }); };
  if (!isJsonObject(c) || Object.keys(c).length === 0) {
    E("run_context", "run_context contract must be a non-empty object (required and/or defaults)");
    return errs;
  }
  for (const key of keysNotIn(c, RUN_CONTEXT_KEYS)) E(`run_context.${key}`, 'unknown key; allowed: ["defaults", "required"]');
  const referenced = referKeys(graph);
  if ("required" in c) {
    const req = c["required"];
    if (!(isArr(req) && req.length > 0 && req.every((k) => isStr(k) && RUN_KEY_OK.test(k)))) {
      E("run_context.required", "required must be a non-empty list of identifier strings");
    } else {
      const list = req as string[];
      if (new Set(list).size !== list.length) E("run_context.required", "required keys must be unique");
      else {
        const unref = list.filter((k) => !referenced.has(k));
        if (unref.length > 0) E("run_context.required", `declared required key(s) ${pyList(unref)} never referenced as {run.KEY} in operative text (goal/context/question/profile/fan-out) — bind what you declare`);
      }
    }
  }
  if ("defaults" in c) {
    const d = c["defaults"];
    if (!isJsonObject(d) || Object.keys(d).length === 0) E("run_context.defaults", "defaults must be a non-empty object of identifier -> non-empty string");
    else {
      for (const k of Object.keys(d).sort()) {
        if (!RUN_KEY_OK.test(k)) E("run_context.defaults", `invalid key ${pyRepr(k)}: expected identifier`);
        else if (blank(d[k])) E("run_context.defaults", `defaults[${pyRepr(k)}] must be a non-empty string`);
      }
    }
  }
  return errs;
}

function paramsErrors(graph: Dict): GraphError[] {
  if (!("params" in graph)) return [];
  const errs: GraphError[] = [];
  const E = (field: string, msg: string): void => { errs.push({ node: null, field, msg }); };
  const p = graph["params"];
  if ("run_context" in graph) E("params", "graph declares both `params` and a `run_context` contract block — one contract per graph: `params` is the typed superset of #126");
  if (!isJsonObject(p) || Object.keys(p).length === 0) {
    E("params", "params must be a non-empty object of slot -> declaration");
    return errs;
  }
  const nodes = arr(graph["nodes"]).filter(isJsonObject);
  const referenced = referKeys(graph);
  for (const slot of Object.keys(p).sort()) {
    const d = p[slot];
    const f = `params.${slot}`;
    if (!RUN_KEY_OK.test(slot)) E(f, `invalid slot name ${pyRepr(slot)}: expected identifier`);
    else if (!isJsonObject(d)) E(f, "declaration must be an object (kind/desc/domain/default)");
    else {
      for (const k of keysNotIn(d, PARAM_KEYS)) E(`${f}.${k}`, `unknown key; allowed: ${pyList([...PARAM_KEYS].sort())}`);
      const kind = d["kind"];
      const dom = d["domain"];
      if (kind !== "pin" && kind !== "tune") E(`${f}.kind`, 'kind must be "pin" or "tune"');
      else {
        if ("desc" in d && blank(d["desc"])) E(`${f}.desc`, "desc must be a non-empty string");
        if (kind === "pin") {
          if ("default" in d || "domain" in d) E(f, "pin slots carry run content: no default, no domain — a knob belongs in a tune slot");
        } else if (!distinctStrings(dom)) {
          E(`${f}.domain`, "tune needs a domain: non-empty list of distinct non-empty strings");
        } else if ("default" in d && !dom.includes(d["default"] as string)) {
          E(`${f}.default`, `default ${pyRepr(d["default"])} is outside the domain ${pyList(dom)}`);
        }
      }
    }
  }
  const declared = new Set(Object.keys(p).filter((k) => RUN_KEY_OK.test(k)));
  const dead = sortedOf([...declared].filter((k) => !referenced.has(k)));
  if (dead.length > 0) E("params", `declared slot(s) ${pyList(dead)} never referenced as {run.KEY} in operative text nor used by a where/by gate — bind what you declare`);
  const undeclared = sortedOf([...referenced].filter((k) => !declared.has(k)));
  if (undeclared.length > 0) E("params", `operative {run.KEY} ref(s) ${pyList(undeclared)} are not declared — with a params block the contract is TOTAL: declare every binding the nodes consume`);
  for (const n of nodes) {
    const at = `nodes.${pyStr(n["id"] ?? null)}`;
    const t = isStr(n["type"]) ? n["type"] : "agent";
    const typeKeys: readonly string[] = t === "agent" ? AGENT_KEYS : t === "gate" ? GATE_KEYS : t === "echo" ? ECHO_KEYS : t === "exec" ? EXEC_KEYS : JOIN_KEYS;
    const where = obj(n["where"]);
    if (n["where"] !== undefined && n["where"] !== null) {
      const f = `${at}.where`;
      if (where === undefined) E(f, "where must be an object {param, in}");
      else {
        for (const k of keysNotIn(where, WHERE_KEYS)) E(`${f}.${k}`, `unknown key; allowed: ${pyList([...WHERE_KEYS].sort())}`);
        const ps = where["param"];
        const inv = where["in"];
        const decl = isStr(ps) && declared.has(ps) ? obj(p[ps]) : undefined;
        if (decl === undefined) E(`${f}.param`, `names an undeclared slot ${pyRepr(ps ?? null)} — params is the contract`);
        else if (decl["kind"] !== "tune") E(`${f}.param`, `slot ${pyRepr(ps ?? null)} is a pin — where/by gate on tune slots only`);
        else if (!distinctStrings(inv)) E(`${f}.in`, "in must be a non-empty list of distinct non-empty strings");
        else {
          const domain = arr(decl["domain"]) as string[];
          const outside = inv.filter((x) => !domain.includes(x));
          if (outside.length > 0) E(`${f}.in`, `value(s) ${pyList(outside)} outside the domain — a presence gate can never fire nor pass as written`);
        }
      }
    }
    const by = n["by"];
    if (by !== undefined && by !== null) {
      const f = `${at}.by`;
      const cases0 = obj(by);
      if (cases0 === undefined || Object.keys(cases0).length === 0) E(f, "by must be a non-empty object slot -> case -> patch");
      else {
        for (const slotKey of Object.keys(cases0).sort()) {
          const ff = `${f}.${slotKey}`;
          const decl = declared.has(slotKey) ? obj(p[slotKey]) : undefined;
          if (decl === undefined) E(ff, `names an undeclared slot ${pyRepr(slotKey)} — params is the contract`);
          else if (decl["kind"] !== "tune") E(ff, `slot ${pyRepr(slotKey)} is a pin — where/by gate on tune slots only`);
          else {
            const cases = obj(cases0[slotKey]);
            if (cases === undefined || Object.keys(cases).length === 0) E(ff, "cases must be a non-empty object case -> patch");
            else {
              for (const caseName of Object.keys(cases).sort()) {
                if (!arr(decl["domain"]).includes(caseName)) E(`${ff}.${caseName}`, "case outside the domain — a patch that can never apply is a typo");
                else {
                  const patch = obj(cases[caseName]);
                  if (patch === undefined || Object.keys(patch).length === 0) E(`${ff}.${caseName}`, "patch must be a non-empty object of node fields");
                  else for (const pk of keysNotIn(patch, typeKeys)) E(`${ff}.${caseName}.${pk}`, `patch key not allowed on ${t} nodes`);
                }
              }
            }
          }
        }
      }
    }
  }
  return errs;
}

/** The `defaults` block; the bake re-runs this. */
function defaultsErrors(d: JsonValue, env: ValidateEnv): GraphError[] {
  const errs: GraphError[] = [];
  const E = (field: string, msg: string): void => { errs.push({ node: null, field, msg }); };
  const atDefaults = (field: string, msg: string): void => E(`defaults.${field}`, msg);
  if (!isJsonObject(d)) return [{ node: null, field: "defaults", msg: "defaults must be an object" }];
  for (const k of keysNotIn(d, DEFAULTS_KEYS)) E(`defaults.${k}`, `unknown key; allowed: ${jsonList([...DEFAULTS_KEYS].sort())}`);
  capBoundErrors(d, atDefaults);
  const reasonRow = reasoningLevelError(d["reasoning"], env);
  if (reasonRow !== null) E("defaults.reasoning", reasonRow);
  if (d["schema"] !== undefined && d["schema"] !== null) {
    if (!isJsonObject(d["schema"])) E("defaults.schema", "schema must be an object");
    else schemaCheck(d["schema"], "defaults.schema", E);
  }
  if (d["model"] !== undefined && d["model"] !== null && !isStr(d["model"])) E("defaults.model", "model must be a string");
  if (d["require_route"] !== undefined && d["require_route"] !== null && !isBool(d["require_route"])) E("defaults.require_route", `require_route ${pyRepr(d["require_route"])} must be a boolean`);
  providerErrors(d, atDefaults);
  if (d["context"] !== undefined && d["context"] !== null && !isStr(d["context"])) E("defaults.context", "context must be a string");
  if ("after_partial" in d && !isBool(d["after_partial"])) E("defaults.after_partial", `after_partial ${pyRepr(d["after_partial"])} must be a boolean`);
  if ("retry" in d) errs.push(...retryBlockErrors(d["retry"], "defaults.retry"));
  fallbackModelErrors(d, atDefaults);
  return errs;
}

/** The include block gets no shape rows: nothing expands or scans its entries. */
export function structuralErrors(graph: Dict, env: ValidateEnv): GraphError[] {
  const errs: GraphError[] = [];
  const E = (field: string, msg: string): void => { errs.push({ node: null, field, msg }); };
  if (!("nodes" in graph) && !("include" in graph) && graph["old"] !== undefined && graph["old"] !== null && graph["new"] !== undefined && graph["new"] !== null) {
    return [{ node: null, field: "nodes", msg: "amend ENVELOPE, not a graph: this is the stored amends.jsonl row shape {at, old, new} — a ledger OUTPUT. Rule: an amend call takes the GRAPH document ({name?, nodes:[...]}) or a patch object; replay the row by sending its 'new' half" }];
  }
  const unknownKeyMsg = `unknown graph key; allowed: ${pyList([...GRAPH_KEYS].sort())}`;
  for (const key of keysNotIn(graph, GRAPH_KEYS)) E(key, PLACED_KEYS.has(key) ? unknownKeyMsg : wrongKey(key, GRAPH_KEYS, "the graph", unknownKeyMsg));
  if ("grammar" in graph) {
    const value = graph["grammar"];
    if (!isStr(value) || value !== "wf/1") E("grammar", `unsupported grammar ${pyRepr(value)}; this reader supports: ["wf/1"] (absent = 'wf/1')`);
  }
  for (const key of LANE_WIDTH_KEYS) {
    if (key in graph && !(isPyInt(graph[key]) && graph[key] > 0)) E(key, `${key} must be a positive integer`);
  }
  if (graph[BUDGET_KEY] !== undefined && graph[BUDGET_KEY] !== null) {
    for (const m of budgetShapeErrors(graph[BUDGET_KEY], "graph root")) E(BUDGET_KEY, m);
  }
  if ("max_seats" in graph) {
    const msg = seatCapError(graph["max_seats"], "graph max_seats");
    if (msg !== null) E("max_seats", msg);
  }
  if ("requires_plugin" in graph && versionTuple(graph["requires_plugin"]) === null) E("requires_plugin", `requires_plugin ${pyRepr(graph["requires_plugin"])} invalid: must be a dot-integer version string like '1.2.0'`);
  errs.push(...resultErrors(graph), ...onExitErrors(graph));
  const tierRow = wakeTierError(graph, "graph");
  if (tierRow !== null) E("wake_tier", tierRow);
  errs.push(...runContextContractErrors(graph), ...paramsErrors(graph));
  if (!(isJsonObject(graph["params"]) && Object.keys(graph["params"]).length > 0)) {
    for (const n of arr(graph["nodes"])) {
      if (isJsonObject(n) && ("where" in n || "by" in n)) E(`nodes.${pyStr(n["id"] ?? null)}`, "where/by require a top-level params contract block — the door materializes the seam only for graphs that declare it");
    }
  }
  if ("defaults" in graph) errs.push(...defaultsErrors(graph["defaults"], env));
  if ("model_policy" in graph) errs.push(...modelPolicyShapeErrors(graph["model_policy"]));
  if (!modelNamesValid([...env.models.forbiddenModels])) E("model.workflows_forbidden_models", "seat forbidden model floor must be a list of non-empty strings");
  for (const key of ["name", "description"]) {
    if (key in graph && blank(graph[key])) E(key, `${key} must be a non-empty string`);
  }
  const prov = obj(graph["provenance"]);
  if ("provenance" in graph) {
    if (prov === undefined) E("provenance", "provenance must be an object");
    else for (const key of keysNotIn(prov, PROVENANCE_KEYS)) E(`provenance.${key}`, `unknown key; allowed: ${jsonList([...PROVENANCE_KEYS].sort())}`);
  }
  return errs;
}

/** The knob family's ceiling rows (owner clamps happen at launch, not here). */
export function knobErrors(graph: Dict): GraphError[] {
  const errs: GraphError[] = [];
  const E = (field: string, msg: string): void => { errs.push({ node: null, field, msg }); };
  for (const key of LANE_WIDTH_KEYS) {
    if (key in graph) {
      const v = graph[key];
      if (!isPyInt(v) || v < 1) E(key, `${key} must be a positive int (cap ${CONCURRENCY_CAP})`);
      else if (v > CONCURRENCY_CAP) E(key, `${key} ${v} exceeds cap ${CONCURRENCY_CAP}`);
    }
  }
  const rt = obj(graph["retry"]);
  if ("retry" in graph) {
    if (rt === undefined) E("retry", "retry must be an object");
    else {
      const stray = keysNotIn(rt, GRAPH_RETRY_KEYS);
      const [first] = stray;
      if (first !== undefined) E("retry", wrongKey(first, GRAPH_RETRY_KEYS, "retry", `unknown key; allowed: ${pyList(sortedOf(GRAPH_RETRY_KEYS))}`));
      if ("mode" in rt && !(RETRY_MODES as readonly string[]).includes(strOrEmpty(rt["mode"]))) E("retry.mode", `invalid retry.mode ${pyRepr(rt["mode"])}; allowed: ${pyList([...RETRY_MODES].sort())}`);
      const rf = rt["resume_floor_s"];
      if ("resume_floor_s" in rt && (!isNum(rf) || !Number.isFinite(rf) || rf < 1)) E("retry.resume_floor_s", "resume_floor_s must be a finite positive number of seconds");
    }
  }
  return errs;
}