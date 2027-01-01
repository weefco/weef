import type { JsonValue } from "./types.ts";
import { isJsonObject, pyRepr, pyStr } from "../json.ts";
import { probeOnHost } from "./argv.ts";
import { gateWhenRefIssue, type NodeCtx } from "./edges.ts";
import type { ValidateEnv } from "./env.ts";
import type { GraphError } from "./errors.ts";
import { ancestryIndexOf, laneWallsOf } from "./graph-walk.ts";
import { FANOUT_RACE_MIN_ITEMS, fanoutMajority } from "./laws.ts";
import { referKeys } from "./runrefs.ts";
import { DEFAULT_SHAPE, SINGLE_CALL, shapePreset } from "./types.ts";
import { outPathRefs, parseWhen } from "./when.ts";
import { readRef } from "./refs.ts";
import { arr, declaredNonNull, isArr, isNum, isPyInt, isStr, nodeId, obj, truthy } from "./wire.ts";
import type { Dict } from "./wire.ts";

// Warnings of the door: never fatal, never a rejection row.

export function p95Warnings(baked: Dict): GraphError[] {
  const rows: GraphError[] = [];
  for (const n of arr(baked["nodes"])) {
    if (!isJsonObject(n) || n["type"] !== "agent" || n["mode"] === SINGLE_CALL) continue;
    const declared = n["shape"];
    const shape = truthy(declared) ? declared : DEFAULT_SHAPE;
    const budget = shapePreset(shape)?.max_turns;
    // A null shape bakes no preset, and a null cap is an agent without one.
    const cap = n["max_turns"];
    if (budget !== undefined && isNum(cap) && cap < budget) {
      rows.push({
        node: isStr(n["id"]) ? nodeId(n["id"]) : null,
        field: "max_turns",
        msg: `max_turns ${pyStr(cap)} is below shape ${pyRepr(shape)} p95 budget ${budget}; leave max_turns unset to use the preset, or keep a measured explicit cap`,
      });
    }
  }
  return rows;
}

/** A hold that the gate rule lets by, since some lane outlives it, over a consumer whose own wall is shorter. */
export function wallInvariantWarnings(graph: Dict): GraphError[] {
  const rows: GraphError[] = [];
  const nodes = arr(graph["nodes"]).filter(isJsonObject);
  const { maxWall, below } = laneWallsOf(nodes, graph["defaults"]);
  for (const n of nodes) {
    const gid = n["id"];
    const hold = n["hold_timeout"];
    if (!isStr(gid) || n["type"] !== "gate" || !isNum(hold) || hold <= 0) continue;
    if (maxWall === undefined || hold > maxWall) continue;
    for (const [c, w] of below(gid).filter(([, wall]) => wall < hold).sort(([a], [b]) => (a < b ? -1 : 1))) {
      rows.push({
        node: nodeId(gid),
        field: "hold_timeout",
        msg: `gate ${pyRepr(gid)} can hold ${pyStr(hold)}s past after-consumer ${pyRepr(c)} lane wall ${pyStr(w)}s — the shepherd lane dies mid-collection at the wall (#475); raise ${c}'s timeout or lower the hold`,
      });
    }
  }
  return rows;
}

/** The probe lint answers from `env`'s residency data, so an unprobed path reads absent. */
export function lintWarnings(baked: Dict, env: ValidateEnv, waits: NodeCtx["waits"]): GraphError[] {
  const out: GraphError[] = [];
  const nodes = arr(baked["nodes"]).filter(isJsonObject);
  const byId = new Map<string, Dict>();
  for (const n of nodes) if (isStr(n["id"])) byId.set(n["id"], n);
  const ids = new Set(byId.keys());
  const ancestry = ancestryIndexOf(nodes);
  for (const n of nodes) {
    const nid = isStr(n["id"]) ? nodeId(n["id"]) : null;
    const when = n["when"];
    if (isStr(when) && (n["type"] === "gate" || n["type"] === "agent") && parseWhen(when).ok) {
      for (const ref of outPathRefs(when)) {
        if (ref.path.length === 0) continue; // `out.a` alone names the whole artifact, not a field of it
        const reading = readRef([ref.head, ...ref.path].join("."), ids);
        const headName = reading.head;
        const head = byId.get(headName);
        const segs = reading.path;
        if (head === undefined || segs.length === 0 || isJsonObject(head["fanout"])) continue; // a fan-out's out is the results LIST
        if (head["type"] === "gate") {
          const issue = gateWhenRefIssue(`out.${headName}.${segs.join(".")}`, headName, head, segs[0] as string);
          if (issue !== null) out.push({ node: nid, field: "when", msg: issue[1] });
          continue;
        }
        let cur: JsonValue | undefined = head["schema"];
        let miss: string | undefined;
        for (const seg of segs) {
          const props = isJsonObject(cur) ? obj(cur["properties"]) : undefined;
          if (props === undefined) {
            miss = undefined;
            break;
          }
          // `hasOwn`, not `in`: the prototype declares nothing.
          if (!Object.hasOwn(props, seg)) {
            miss = seg;
            break;
          }
          cur = props[seg];
        }
        if (miss !== undefined) {
          out.push({
            node: nid,
            field: "when",
            msg: `when ref ${pyRepr(`out.${headName}.${segs.join(".")}`)}: ${pyRepr(headName)}'s schema declares no property ${pyRepr(miss)} — this branch is dead unless the child emits the undeclared key anyway (the runner commits output raw, not pruned to schema)`,
          });
        }
      }
    }
    const wait = obj(n["wait"]);
    const argv = wait === undefined ? undefined : isArr(wait["until_argv"]) ? arr(wait["until_argv"]).filter(isStr) : undefined;
    if (
      n["type"] === "gate" &&
      argv !== undefined &&
      argv.length > 0 &&
      argv.length === arr(wait?.["until_argv"]).length &&
      argv.every((a) => a !== "") &&
      !waits(String(nid), "wait.until_argv[0]", argv[0] ?? "") &&
      !probeOnHost(argv[0] ?? "", env)
    ) {
      out.push({
        node: nid,
        field: "wait.until_argv",
        msg: `probe ${pyRepr(argv[0] ?? "")} is not executable on the validating host — the gate would park re-running it until timeout_s (host check only: the launch host may differ)`,
      });
    }
    const fo = obj(n["fanout"]);
    if (fo !== undefined) {
      const items = fo["items"];
      const q = fo["quorum"];
      const drain = fo["quorum_drain_s"];
      // With a window nothing is cancelled at the bar: the author has said how long the others may take.
      if (isArr(items) && isPyInt(q) && q > 0 && q < items.length && !(isNum(drain) && drain > 0)) {
        out.push({
          node: nid,
          field: "fanout.quorum",
          msg: `fanout.quorum ${q} is below the ${items.length} literal items: ${items.length - q} item(s) cancel at the quorum moment, possibly mid-run (a race wants this, a coverage fan-out does not)`,
        });
      }
      // Without a waiting policy of its own a wave races at the implicit majority, which a fan-out written for coverage
      // rarely means. The wave reads a null policy as not set.
      const policyAuthored = declaredNonNull(fo, "quorum") !== undefined
        || declaredNonNull(fo, "quorum_mode") !== undefined;
      const sized = isArr(items) && items.length >= FANOUT_RACE_MIN_ITEMS;
      if (!policyAuthored && (sized || isStr(fo["items_from"]))) {
        const size = sized
          ? `the ${String((items as JsonValue[]).length)}-item wave races at the implicit majority (${String(fanoutMajority((items as JsonValue[]).length))} of ${String((items as JsonValue[]).length)} = n//2+1)`
          : "items_from sizes the wave at launch, so a wave of 3 or more items races at the implicit majority (n//2+1)";
        out.push({
          node: nid,
          field: "fanout",
          msg: `fan-out: ${size}; `
            + (isNum(drain) ? `once that many answers land, fanout.quorum_drain_s gives the other items ${pyStr(drain)}s more, those not started too, and what is not over by then is cancelled`
              : "the wave starts nothing more once that many answers land, and the lanes it leaves behind cancel un-started")
            + ' — author fanout.quorum to name the bar, or fanout.quorum_mode "all" to wait for every item',
        });
      }
    }
    // A consolidate step reads its inputs when its fan-out starts (engine/fan-cell.ts). A head with no ordering edge to the
    // fan-out stays silent: whether it has committed by then is not known at the door.
    const con = obj(n["consolidate"]);
    if (con !== undefined && isStr(con["from"]) && (n["type"] === undefined || n["type"] === "agent") && isArr(n["inputs"])) {
      const from = con["from"];
      const step = isStr(n["id"]) ? n["id"] : "";
      for (const ref of n["inputs"].filter(isStr)) {
        const head = readRef(ref, ids).head;
        const headNode = byId.get(head);
        if (head !== from && !(headNode !== undefined && ancestry.upstreamOf(headNode, from))) continue;
        const why = head === from
          ? `${pyRepr(head)} is the fan-out it consolidates`
          : `${pyRepr(head)} waits on the fan-out ${pyRepr(from)}`;
        out.push({
          node: nid,
          field: "inputs",
          msg: `consolidate step ${pyRepr(step)} lists ${pyRepr(ref)} under inputs, but ${why} and has no output when the fan-out starts — the inputs read fails, no batch starts, and the step fails with nothing taken in; leave ${pyRepr(head)} out of inputs, the batches get the fan-out's items anyway`,
        });
      }
    }
  }
  return out;
}

/** `meta.params` against the graph's operative refs. */
export function s12Warnings(body: Dict, meta: Dict): string[] {
  const referenced = referKeys(body);
  const params = obj(meta["params"]);
  const declared = new Set(params === undefined ? [] : Object.keys(params));
  const missing = [...referenced].filter((k) => !declared.has(k)).sort();
  const dead = [...declared].filter((k) => !referenced.has(k)).sort();
  const rows: string[] = [];
  if (missing.length > 0) rows.push("s12 uncontracted run_context refs: " + missing.join(", "));
  if (dead.length > 0) rows.push("s12 dead declared params: " + dead.join(", "));
  return rows;
}