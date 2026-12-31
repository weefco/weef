import type { JsonValue } from "./types.ts";
import { near } from "../near.ts";
import { isJsonObject, pyList, pyRepr, pyStr } from "../json.ts";
import { edgeErrors, gateErrors } from "./edges.ts";
import type { GateProgram, NodeCtx } from "./edges.ts";
import { execErrors } from "./exec.ts";
import type { ValidateEnv } from "./env.ts";
import type { GraphError } from "./errors.ts";
import { afterIds, ancestryIndexOf, cycleNodes, laneWallsOf, type LaneWalls } from "./graph-walk.ts";
import { BC_ITEM_TOKEN, BUDGET_KEY, FANOUT_RACE_MIN_ITEMS, ID_ITEM_ALIAS, ID_OK, SCOPE_NODE, budgetShapeErrors, capBoundErrors, fallbackModelErrors, fanoutRaceBar, noFanout, providerErrors, reasoningLevelError, retryBlockErrors, runDirRelative, schemaCheck, wakeTierError } from "./laws.ts";
import { ambiguousRefMsg, readRef } from "./refs.ts";
import { AGENT_MODES, BEAD_CLOSE_KEYS, CONSOLIDATE_KEYS, DECLARED_EFFECT_EXTERNAL_KEYS, DECLARED_EFFECT_LOCAL_KEYS, HARVEST_POLICIES, ON_FAIL_KEYWORDS, QUORUM_MODES, REWORK_KEYS, SHAPE_PRESETS, SINGLE_CALL, SINGLE_CALL_PRESET, shapePreset } from "./types.ts";
import { blank, isArr, isBool, isNum, isPyInt, isStr, jsonList, nodeId, obj, keysNotIn, stringWhenPresent, truthy, wrongKey, type Dict } from "./wire.ts";
import { AGENT_KEYS, ECHO_KEYS, EXEC_KEYS, FANOUT_KEYS, GATE_KEYS, JOIN_KEYS, PLACED_KEYS } from "./parse.ts";

// LOWERCASE hex only: the census compares the declared text byte for byte; the ledger's opposite law (any case) is in `rules-ledger.ts`.
const EFFECT_SHA_HEX64 = /^[0-9a-f]{64}$/;

const TITLE_CHARS = 100;

/** What an agent without tools, or one that answers once, cannot do. */
const NOT_IN_ONE_CALL: readonly (readonly [key: string, why: string])[] = [
  ["fanout", "single_call nodes make one model call: fanout is not supported"],
  ["repo", "single_call nodes have zero tools and cannot own a repo lane"],
  ["publishes", "single_call nodes have zero tools and cannot publish"],
  ["bead_close", "single_call nodes have zero tools and cannot close a bead"],
  ["shape", "shape presets are agent-run budgets; single_call uses its own small preset"],
];

/** For how many different unknown names in `after` the nearest steps are looked for. */
const HINTS = 10;

// The per-node ladder, in the row order the snapshot pins; `judged` is told of each file that a gate's check will start.
export function graphNodeErrors(nodes: readonly JsonValue[], env: ValidateEnv, defaults: unknown, judged: (program: GateProgram) => void): GraphError[] {
  const errs: GraphError[] = [];
  const E = (node: JsonValue | null, field: string, msg: string): void => { errs.push({ node, field, msg }); };
  if (!isArr(nodes) || nodes.length === 0) return [{ node: null, field: "nodes", msg: "nodes must be a non-empty list" }];
  const firstBad = nodes.findIndex((n) => !isJsonObject(n));
  if (firstBad >= 0) return [{ node: null, field: `nodes[${firstBad}]`, msg: `nodes[${firstBad}] is not an object` }];
  const objs = nodes as Dict[];
  const ids: JsonValue[] = objs.map((n) => n["id"] ?? null);
  if (!ids.every((i) => truthy(i))) E(null, "nodes", "missing node ids");
  const counts = new Map<string, number>();
  ids.forEach((i) => counts.set(pyStr(i), (counts.get(pyStr(i)) ?? 0) + 1));
  if (counts.size !== ids.length) E(null, "nodes", `duplicate node ids: ${pyList([...counts].filter(([, c]) => c > 1).map(([k]) => k).sort())}`);
  if (!ids.every((i) => truthy(i))) return errs;
  for (const i of ids) {
    if (!isStr(i) || !ID_OK.test(i)) E(i, "id", `invalid node id ${pyRepr(i)} (alnum start, [A-Za-z0-9_.-], <=64)`);
    if (!isStr(i)) return errs;
  }
  const fans = new Set<string>();
  const folds = new Set<string>();
  for (const n of objs) {
    if (n["type"] !== "agent" || !isStr(n["id"])) continue;
    if (!noFanout(n)) fans.add(n["id"]);
    if (obj(n["consolidate"]) !== undefined) folds.add(n["id"]);
  }
  for (const i of ids) {
    if (!isStr(i)) continue;
    const alias = ID_ITEM_ALIAS.exec(i);
    if (alias === null) continue;
    const fan = alias[1] ?? "", item = alias[2] ?? "";
    if (fans.has(fan)) E(i, "id", `node id ${pyRepr(i)} aliases item ${item} of fan-out node ${pyRepr(fan)}: work/${fan}.${item} and nodes/${fan}.${item}.json are that item's work dir and record, so this node has neither of its own — rename the solo node (the .<int> suffix is a fan-out's item address, and the item count is dynamic)`);
    else if (folds.has(fan)) E(i, "id", `node id ${pyRepr(i)} aliases batch ${item} of consolidate node ${pyRepr(fan)}: work/${fan}.${item} is that batch's work dir, so this node has none of its own — rename the solo node (the .<int> suffix is a consolidate step's batch address, and the batch count is dynamic)`);
  }
  const idset = new Set<string>(ids as string[]);
  const byidOf = new Map<string, Dict>();
  for (const n of objs) byidOf.set(n["id"] as string, n);
  const ancestry = ancestryIndexOf(objs);
  let walls: LaneWalls | undefined;
  const nearTo = new Map<string, readonly string[]>();

  for (const n of objs) {
    const nid = n["id"] as string;
    const t = n["type"];
    let typeKeys: readonly string[] | null;
    if (t === "join") typeKeys = JOIN_KEYS;
    else if (t === "exec") typeKeys = EXEC_KEYS;
    else if (t === "agent" || t === "gate" || t === "echo") typeKeys = t === "agent" ? AGENT_KEYS : t === "gate" ? GATE_KEYS : ECHO_KEYS;
    else { typeKeys = null; E(nid, "type", "type must be agent|gate|echo|join|exec"); }
    if (typeKeys !== null) {
      const about = t === "gate" || t === "join" ? `a ${String(t)}` : `an ${String(t)}`;
      const list = `unknown key for a node of type ${String(t)}; allowed: ${jsonList([...typeKeys].sort())}`;
      for (const k of keysNotIn(n, typeKeys)) {
        if ((t === "agent" && k === "wait") || (t === "gate" && k === "inputs") || (t !== "exec" && (k === "after_partial" || k === "order_only" || k === "read_only"))) continue;
        E(nid, k, PLACED_KEYS.has(k) ? list : wrongKey(k, typeKeys, about, list));
      }
    }
    for (const a of afterIds(n)) if (!idset.has(a)) {
      // Each name is compared with every step, so it is looked up once, and only the first few different ones are.
      if (!nearTo.has(a) && nearTo.size < HINTS) nearTo.set(a, near(a, [...idset]));
      const hits = (nearTo.get(a) ?? []).filter((id) => id !== nid).slice(0, 2);
      E(nid, "after", `references unknown 'after': ${pyStr(a)}${hits.length === 0 ? "" : `: did you mean ${hits.map((id) => `'${id}'`).join(" or ")}?`}`);
    }
    fallbackModelErrors(n, (f, m) => E(nid, f, m));
    if ("toolsets" in n) {
      const ts = n["toolsets"];
      if (!(isStr(ts) || (isArr(ts) && ts.every((x) => isStr(x) && x.trim() !== "")))) {
        E(nid, "toolsets", `toolsets ${pyRepr(ts)} invalid: must be a list of non-empty toolset-name strings (or a comma-separated string)`);
      } else if ((isArr(ts) && ts.length === 0) || (isStr(ts) && !ts.split(",").some((s) => s.trim() !== ""))) {
        E(nid, "toolsets", `toolsets ${pyRepr(ts)} declares an EMPTY selection the runner cannot honor: an omitted -t BROADENS to the seat's default toolsets. Name at least one toolset, or use toolsets "none" to opt out explicitly (flag omitted, seat defaults apply).`);
      }
    }
    const tierRow = wakeTierError(n, SCOPE_NODE);
    if (tierRow !== null) E(nid, "wake_tier", tierRow);
    if ("harvest_policy" in n) {
      const hp = n["harvest_policy"];
      if (!isStr(hp) || !(HARVEST_POLICIES as readonly string[]).includes(hp)) {
        E(nid, "harvest_policy", `harvest_policy ${pyRepr(hp)} invalid: must be one of ${jsonList(HARVEST_POLICIES)} (strict = a harvest-on-death partial blocks plain after-edges; validate = a schema-valid, self-declared-complete harvest commits done)`);
      } else if (truthy(n["fanout"])) E(nid, "harvest_policy", "harvest_policy is meaningless on a fan-out node (the aggregate already merges harvested items as done credit); set it on solo agent nodes");
    }
    if ("read_only" in n) {
      if (t !== "agent") E(nid, "read_only", "read_only is agent-only (it restricts a spawned child's tool surface; gate/echo/join spawn nothing)");
      else if (!isBool(n["read_only"])) E(nid, "read_only", "read_only must be a boolean (true = spawn this node with the read-only tool surface)");
    }
    if ("display_title" in n) {
      const title = n["display_title"];
      if (!isStr(title) || title.trim() === "") E(nid, "display_title", "display_title must be a non-empty display string");
      else if ([...title].length > TITLE_CHARS) E(nid, "display_title", `display_title is ${[...title].length} chars; the cap is ${TITLE_CHARS}`);
    }
    if ("retry" in n) for (const e of retryBlockErrors(n["retry"], "retry")) errs.push({ node: nodeId(nid), field: e.field, msg: e.msg });
    if ("rework" in n) {
      const rw = n["rework"];
      const shape = "rework must be {to, max_iters?} — `to` names the node the verdict sends work back to";
      if (t !== "agent") E(nid, "rework", "rework is agent-only (gate/echo/join cannot loop work back)");
      else if (!isJsonObject(rw)) E(nid, "rework", shape);
      else {
        const stray = keysNotIn(rw, REWORK_KEYS);
        const [first] = stray;
        if (first !== undefined) E(nid, "rework", wrongKey(first, REWORK_KEYS, "rework", shape));
        else if (!("to" in rw)) E(nid, "rework", shape);
        else {
          const tgt = rw["to"];
          if (!isStr(tgt) || !idset.has(tgt)) E(nid, "rework.to", `rework.to ${pyRepr(tgt ?? null)} must name an existing node id`);
          else if (tgt === nid) E(nid, "rework.to", "rework.to must name a DIFFERENT node (self-loops are the retry ladder's job, not a cycle's)");
          const mi = rw["max_iters"];
          if ("max_iters" in rw && (!isPyInt(mi) || mi < 1 || mi > 8)) E(nid, "rework.max_iters", "rework.max_iters must be an integer in [1, 8] (a bounded loop, not a spin)");
          if (truthy(n["fanout"])) E(nid, "rework", "rework is not defined on a fan-out node (the loop targets the fan; set it on the solo agent)");
        }
      }
    }
    if ("publishes" in n) {
      if (t === "gate") E(nid, "publishes", "publishes is meaningless on gate nodes (agent/echo only — a gate has no side effects to declare)");
      else if (!isBool(n["publishes"])) E(nid, "publishes", "publishes must be a boolean (true = this node has publication side effects; the runner refuses it until a verified suite proof token exists)");
    }
    if ("suite_proof" in n) {
      if (t === "echo") E(nid, "suite_proof", "suite_proof is meaningless on echo nodes (agent/gate only — an echo proves nothing)");
      else if (!isBool(n["suite_proof"])) E(nid, "suite_proof", "suite_proof must be a boolean (true = committing done mints a suite proof token)");
    }
    if ("effects" in n) {
      const ef = n["effects"];
      if (!isArr(ef) || ef.length === 0) E(nid, "effects", "effects must be a non-empty list of effect-receipt objects {file, sha256?, min_bytes?}");
      else if (ef.length > 8) E(nid, "effects", `effects has ${ef.length} rows; the cap is 8`);
      else ef.forEach((row, j) => {
        const fld = `effects[${j}]`;
        if (!isJsonObject(row)) { E(nid, fld, "each effect receipt must be an object {file, sha256?, min_bytes?}"); return; }
        const allowed: readonly string[] = "target" in row ? DECLARED_EFFECT_EXTERNAL_KEYS : DECLARED_EFFECT_LOCAL_KEYS;
        const stray = keysNotIn(row, allowed);
        if (stray.length > 0) E(nid, fld, `${fld} unknown key(s) ${pyList(stray)}; allowed: ${[...allowed].sort().join(", ")}`);
        if ("target" in row) {
          for (const key of [...DECLARED_EFFECT_EXTERNAL_KEYS].sort()) if (!isStr(row[key]) || row[key].trim() === "") E(nid, fld, `${fld} ${key} must be a non-empty string`);
          return;
        }
        const f = row["file"];
        if (!isStr(f) || f.trim() === "") E(nid, fld, `${fld} file must be a non-empty string`);
        else if (!runDirRelative(f)) E(nid, fld, `${fld} file ${pyRepr(f)} invalid: must be a run-dir relative path (no absolute path, no '..')`);
        if ("sha256" in row && !(isStr(row["sha256"]) && EFFECT_SHA_HEX64.test(row["sha256"]))) E(nid, fld, `${fld} sha256 must be a 64-hex digest`);
        const mb = row["min_bytes"];
        if (mb !== undefined && mb !== null && (!isPyInt(mb) || mb <= 0)) E(nid, fld, `${fld} min_bytes must be a positive integer`);
      });
    }
    if ("bead_close" in n) {
      const bc = n["bead_close"];
      if (!isJsonObject(bc)) E(nid, "bead_close", "bead_close must be an object {store, id, actor?}");
      else {
        const stray = keysNotIn(bc, BEAD_CLOSE_KEYS);
        if (stray.length > 0) E(nid, "bead_close", `bead_close unknown key(s) ${pyList(stray)}; allowed: store, id, actor`);
        const st = bc["store"];
        if (!isStr(st) || st.trim() === "") E(nid, "bead_close", "bead_close.store must be a non-empty string");
        else if (st.includes("\u0000") || st.includes("\n")) E(nid, "bead_close", "bead_close.store must be a plain path (no NUL/newline)");
        const bi = bc["id"];
        if (!isStr(bi) || bi.trim() === "") E(nid, "bead_close", "bead_close.id must be a non-empty string");
        else if (/\s/u.test(bi)) E(nid, "bead_close", "bead_close.id must contain no whitespace (it rides the store read-back argv)");
        if ("actor" in bc && (blank(bc["actor"]) || !isStr(bc["actor"]))) E(nid, "bead_close", "bead_close.actor, when present, must be a non-empty string");
        if (!truthy(n["fanout"]) && (["id", "actor"] as const).some((k) => isStr(bc[k]) && BC_ITEM_TOKEN.test(bc[k]))) {
          E(nid, "bead_close", "bead_close id/actor item-token interpolation ({FIELD}) requires a fan-out node — nothing resolves the token on a solo/echo commit (drop the braces or fan the node out)");
        }
      }
    }
    capBoundErrors(n, (f, m) => E(nid, f, m));
    for (const k of ["max_api_calls", "max_input_tokens"]) {
      const v = n[k];
      if (v !== undefined && v !== null && (!isPyInt(v) || v < 0)) E(nid, k, `${k} ${pyRepr(v)} invalid (must be a non-negative int)`);
    }
    if (n[BUDGET_KEY] !== undefined && n[BUDGET_KEY] !== null) for (const m of budgetShapeErrors(n[BUDGET_KEY], `node ${pyStr(nid)}`)) E(nid, BUDGET_KEY, m);
    const reasonRow = reasoningLevelError(n["reasoning"], env);
    if (reasonRow !== null) E(nid, "reasoning", reasonRow);
    if ("context" in n && t === "agent") {
      const row = stringWhenPresent(nid, "context", n["context"]);
      if (row !== null) E(nid, row.field, row.msg);
    }
    const ctx: NodeCtx = {
      nodeIds: idset,
      ancestorHas: (target: string) => ancestry.upstreamOf(n, target),
      requiresAncestorHas: (target: string) => ancestry.requiresUpstreamOf(n, target),
      nodes: byidOf,
      get walls() { return walls ??= laneWallsOf([...byidOf.values()], defaults); },
      env,
      judged,
    };
    for (const row of gateErrors(nid, n, ctx)) errs.push(row);
    for (const row of edgeErrors(nid, n, ctx)) errs.push(row);
    if (t === "agent") {
      if ("goal" in n) {
        const goal = n["goal"];
        if (!isStr(goal)) E(nid, "goal", `goal ${pyRepr(goal)} must be a non-empty string`);
        else if (!("fanout" in n) || n["fanout"] === null) { if (goal.trim() === "") E(nid, "goal", goal === "" ? "agent node has no goal" : `goal ${pyRepr(goal)} must be a non-empty string`); }
      }
    // `shapePreset`, not `in SHAPE_PRESETS`: `shape: "constructor"` would be answered by the prototype.
      if (n["shape"] !== undefined && n["shape"] !== null && shapePreset(n["shape"]) === undefined) E(nid, "shape", `shape ${pyRepr(n["shape"])} invalid; allowed: ${pyList(Object.keys(SHAPE_PRESETS).sort())}`);
      if ("mode" in n) {
        if (!(AGENT_MODES as readonly unknown[]).includes(n["mode"])) E(nid, "mode", `mode ${pyRepr(n["mode"])} invalid; allowed: ${pyList(AGENT_MODES)}`);
        else if (n["mode"] === SINGLE_CALL) {
          for (const [key, why] of NOT_IN_ONE_CALL) if (n[key] !== undefined && n[key] !== null) E(nid, key, why);
          const turns = n["max_turns"];
          if (isNum(turns) && turns > SINGLE_CALL_PRESET.max_turns) E(nid, "max_turns", `single_call max_turns must be <= ${SINGLE_CALL_PRESET.max_turns} (one model call; no tool loop exists)`);
        }
      }
      const rp = n["repo"];
      if (rp !== undefined && rp !== null && (!isStr(rp) || rp.trim() === "" || rp.trim() !== rp)) E(nid, "repo", "repo must be a non-empty path string without surrounding whitespace");
      if (n["model"] !== undefined && n["model"] !== null && !isStr(n["model"])) E(nid, "model", "model must be a string");
      providerErrors(n, (f, m) => E(nid, f, m));
      const fo = n["fanout"];
      if (fo !== undefined && fo !== null) {
        if (!isJsonObject(fo)) E(nid, "fanout", "fanout must be an object");
        else {
          const fanoutList = `unknown key; allowed: ${jsonList([...FANOUT_KEYS].sort())}`;
          for (const k of keysNotIn(fo, FANOUT_KEYS)) E(nid, `fanout.${k}`, wrongKey(k, FANOUT_KEYS, "fanout", fanoutList));
          if (fo["items"] === undefined || fo["items"] === null) {
            if (!truthy(fo["items_from"])) E(nid, "fanout", "fanout needs items or items_from");
            else if (!isStr(fo["items_from"])) E(nid, "fanout.items_from", "fanout.items_from must be a '<node_id>.<dotted.path>' string");
          }
          if (fo["items"] !== undefined && fo["items"] !== null && !isArr(fo["items"])) E(nid, "fanout.items", "fanout.items must be a list");
          const items = fo["items"] !== undefined && fo["items"] !== null && isArr(fo["items"]) ? fo["items"] : null;
          if (items !== null && items.length === 0) E(nid, "fanout.items", "fanout.items must be a non-empty literal or use items_from");
          const itemList = items ?? [];
          itemList.forEach((it, i) => { if (isJsonObject(it) && "goal" in it && !(isStr(it["goal"]) && it["goal"].trim() !== "")) E(nid, `fanout.items[${i}].goal`, `fanout.items[${i}].goal must be a non-empty string (it overrides fanout.goal)`); });
          if ("goal" in fo && !isStr(fo["goal"])) E(nid, "fanout.goal", `fanout.goal ${pyRepr(fo["goal"])} must be a non-empty string (the item goal template)`);
          if (itemList.length > 0 && !truthy(fo["goal"]) && !truthy(n["goal"]) && !itemList.every((it) => isJsonObject(it) && isStr(it["goal"]))) E(nid, "fanout.goal", "fanout needs a goal template or a goal on every item");
          const q = fo["quorum"];
          if (q !== undefined && q !== null && (!isPyInt(q) || q < 1)) E(nid, "fanout.quorum", "fanout.quorum must be a positive int");
          const qm = fo["quorum_mode"];
          if (qm !== undefined && qm !== null) {
            if (qm !== "all") E(nid, "fanout.quorum_mode", `fanout.quorum_mode ${pyRepr(qm)} invalid; allowed: ${jsonList([...QUORUM_MODES])}`);
            else if (q !== undefined && q !== null) E(nid, "fanout.quorum_mode", 'fanout.quorum_mode "all" cannot be combined with fanout.quorum (one wave cannot both set a bar and wait past it)');
          }
          const ds = fo["quorum_drain_s"];
          if (ds !== undefined && ds !== null) {
            if (!isNum(ds) || ds < 0) E(nid, "fanout.quorum_drain_s", "fanout.quorum_drain_s must be a number >= 0 (drain-window seconds; 0 = cancel stragglers immediately at the quorum moment)");
            // A window arms when the wave stops starting items, so `fanoutRaceBar` says whether that moment exists; `items_from`
            // passes unseen, its count being the launch's.
            else if (qm === "all") E(nid, "fanout.quorum_drain_s", 'fanout.quorum_mode "all" waits for every item, so fanout.quorum_drain_s has no straggler to drain');
            else if (items !== null && fanoutRaceBar(fo, itemList.length) === undefined) E(nid, "fanout.quorum_drain_s", `fanout.quorum_drain_s needs a wave that races: ${String(itemList.length)} item(s) with no bar wait for every answer — author fanout.quorum, or at least ${String(FANOUT_RACE_MIN_ITEMS)} items, or drop the window`);
          }
          const led = fo["ledger"];
          if (led !== undefined && led !== null && !isArr(led)) E(nid, "fanout.ledger", 'fanout.ledger must be a list of input-ledger rows (one per fan-out item: a \'<node_id>.<dotted.path>\' string or {"source": ..., "artifact": {"file": ..., "sha256": <hex>?}})');
          const fromRef = fo["items_from"];
          if ((fo["items"] === undefined || fo["items"] === null) && isStr(fromRef)) {
            // The head must sit in THIS node's `after` list, not merely be upstream: the law is direct membership.
            const reading = readRef(fromRef, idset);
            if (reading.kind === "ambiguous") E(nid, "fanout.items_from", `fanout.items_from ref ${ambiguousRefMsg(fromRef, reading.head, reading.also)}`);
            else {
              const head = reading.head;
              if (head === nid || !idset.has(head) || !afterIds(n).includes(head)) E(nid, "fanout.items_from", `fanout.items_from ref ${pyRepr(fromRef)} head ${pyRepr(head)} must be an ancestor — a node in this node's \`after\` list (its committed output feeds the fan-out)`);
            }
          }
          const fsc = fo["schema"];
          if (fsc !== undefined && fsc !== null) { if (!isJsonObject(fsc)) E(nid, "fanout.schema", "fanout.schema must be an object"); else schemaCheck(fsc, "fanout.schema", (f, m) => E(nid, f, m)); }
        }
      }
      const con = n["consolidate"];
      if (con !== undefined && con !== null) {
        if (!isJsonObject(con)) E(nid, "consolidate", `consolidate must be an object (keys: ${jsonList([...CONSOLIDATE_KEYS].sort())})`);
        else {
          for (const k of keysNotIn(con, CONSOLIDATE_KEYS)) E(nid, `consolidate.${k}`, `unknown key; allowed: ${jsonList([...CONSOLIDATE_KEYS].sort())}`);
          const from = con["from"];
          if (!isStr(from) || from.trim() === "") E(nid, "consolidate.from", "consolidate.from must name the fan-out node this node consolidates");
          else if (from === nid) E(nid, "consolidate.from", "consolidate.from cannot name itself");
          const batch = con["batch"];
          if (batch !== undefined && batch !== null && (!isPyInt(batch) || batch < 1)) E(nid, "consolidate.batch", "consolidate.batch must be a positive int (1 = consolidate as items finish)");
          if ("fanout" in n && n["fanout"] !== null && n["fanout"] !== undefined) E(nid, "consolidate", "one node is either the fan or its consolidate partner, never both");
          if (noFanout(n) && !("goal" in n)) E(nid, "goal", "consolidate node has no goal (it templates its batch children)");
        }
      } else if (noFanout(n) && !("goal" in n)) {
        E(nid, "goal", "agent node has no goal");
      }
      if (n["require_route"] !== undefined && n["require_route"] !== null && !isBool(n["require_route"])) E(nid, "require_route", `require_route ${pyRepr(n["require_route"])} must be a boolean`);
      if (n["resume_hint"] !== undefined && n["resume_hint"] !== null && !isBool(n["resume_hint"])) E(nid, "resume_hint", `resume_hint ${pyRepr(n["resume_hint"])} must be a boolean`);
      if (n["schema"] !== undefined && n["schema"] !== null) { if (!isJsonObject(n["schema"])) E(nid, "schema", "schema must be an object"); else schemaCheck(n["schema"], "schema", (f, m) => E(nid, f, m)); }
    }
    if (t === "exec") errs.push(...execErrors(nid, n, ctx));
    if (t === "echo") {
    // Parsed JSON leaves only non-finite numbers, so that is what this guard can catch.
      const o = n["output"];
      if (typeof o === "function" || (typeof o === "number" && !Number.isFinite(o))) E(nid, "output", `echo output ${pyRepr(o)} must be a JSON-serialisable value (${typeof o} cannot be committed verbatim)`);
    }
    // Presence-with-a-value, not truthiness: `on_fail: ""` names a target, `on_fail: null` is the key being absent.
    const ofk = n["on_fail"];
    if (ofk !== undefined && ofk !== null && !(isStr(ofk) && (ON_FAIL_KEYWORDS as readonly string[]).includes(ofk))) {
      const tgt = isStr(ofk) ? byidOf.get(ofk) : undefined;
      if (!isStr(ofk) || tgt === undefined) E(nid, "on_fail", `on_fail ${pyRepr(ofk)} must be 'skip', 'abort', or an existing node id`);
      else if (tgt["type"] !== "agent") E(nid, "on_fail", `on_fail target ${pyRepr(ofk)} must be an agent node`);
      else if (ancestry.upstreamOf(n, ofk) || ofk === nid) E(nid, "on_fail", `on_fail target ${pyRepr(ofk)} must not be an ancestor of ${nid}`);
    }
    const ks = n["keys"];
    if (ks === undefined || ks === null) { if (t === "join") E(nid, "keys", "join node needs keys: {label: '<node_id>.<dotted.path>', ...}"); }
    else if (t !== "join") E(nid, "keys", "only join nodes take keys");
    else if (!isJsonObject(ks) || Object.keys(ks).length === 0) E(nid, "keys", "join keys must be a non-empty object {label: '<node_id>.<dotted.path>'}");
    else for (const [label, ref] of Object.entries(ks)) {
      if (label.trim() === "") E(nid, "keys", `join key label ${pyRepr(label)} must be a non-empty string`);
      if (!isStr(ref) || ref.trim() === "") { E(nid, `keys.${label}`, "join key ref must be a non-empty '<node_id>.<dotted.path>' string"); continue; }
      const reading = readRef(ref, idset);
      if (reading.kind === "ambiguous") E(nid, `keys.${label}`, `join key ref ${ambiguousRefMsg(ref, reading.head, reading.also)}`);
      else if (!ancestry.upstreamOf(n, reading.head)) E(nid, `keys.${label}`, `join key ref ${pyRepr(ref)} head ${pyRepr(reading.head)} is not an existing node in its \`after\` ancestry`);
    }
  }

  const stuck = cycleNodes(objs, idset);
  if (stuck.length > 0) E(null, "after", `cycle in graph (nodes still waiting on each other: ${pyList(stuck.sort())})`);

  const fanSeen = new Map<string, string>();
  for (const n of objs) {
    const con = obj(n["consolidate"]);
    if (con === undefined) continue;
    const nid = n["id"] as string;
    const from = con["from"];
    if (!isStr(from) || from === "" || from === nid) continue;
    const tgt = byidOf.get(from);
    if (tgt === undefined) E(nid, "consolidate.from", `consolidate.from ${pyRepr(from)} names no node`);
    else if (!isJsonObject(tgt["fanout"])) E(nid, "consolidate.from", `consolidate.from ${pyRepr(from)} is not a fan-out node`);
    else if (!afterIds(n).includes(from)) E(nid, "consolidate.from", `consolidate.from ${pyRepr(from)} must be in this node's \`after\` list (the cell is an edge)`);
    else {
      const prior = fanSeen.get(from);
      if (prior !== undefined) E(nid, "consolidate.from", `fan-out ${pyRepr(from)} already has consolidate partner ${pyRepr(prior)}; one partner per wave`);
      fanSeen.set(from, nid);
    }
  }
  return errs;
}