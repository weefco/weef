import type { JsonObject, JsonValue, NodeId } from "../../src/grammar/types.ts";
import { toGraph } from "../../src/grammar/parse.ts";
import { wireNodesOf } from "../../src/engine/admit.ts";
import { efp, stampOf } from "../../src/engine/fingerprint.ts";
import {
  addLive, rowsOf, spawnKeyOf,
  type ChildKey, type DrainWindow, type LiveChild, type Paid, type WaveState,
} from "../../src/engine/run-state.ts";
import type { Cell } from "../../src/engine/fan-cell.ts";
import type { FanoutItem, FanoutResolution } from "../../src/engine/fanout.ts";
import type { NodeRecord } from "../../src/engine/state.ts";

type Built = { [key: string]: JsonValue };

/** mulberry32: 32 bits of state, one multiply and one shift per draw, the same stream everywhere. */
export type Rng = {
  readonly next: () => number;
  readonly int: (hi: number) => number;
  readonly chance: (p: number) => boolean;
  readonly pick: <T>(items: readonly T[]) => T;
};

export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (hi: number): number => Math.floor(next() * hi);
  const pick = <T,>(items: readonly T[]): T => {
    const at = int(items.length);
    if (at >= items.length) throw new Error("pick: an empty list has nothing to pick");
    return items[at] as T;
  };
  return { next, int, chance: (p: number): boolean => next() < p, pick };
}

/** The tape draws a decorrelated stream, so a graph never gets to pick its own answers. */
type Case = { readonly seed: number; readonly graph: JsonObject; readonly tape: JsonObject };
export function gauntletCase(seed: number, size: number): Case {
  const graph = genGraph(rng(seed), size);
  return { seed, graph, tape: genTape(rng((seed ^ 0x9e37_79b9) >>> 0), graph) };
}

const typeAt = (u: number): string => (u < 0.71 ? "agent" : u < 0.95 ? "gate" : "echo");
// `chain` is how often a node waits for the one before it: below 1, or no two nodes of a graph ever run at once.
// `fanout` is above its census share, because two fans have to meet for one to end under the other.
// `paidSkip` is not from the census: a property that never sees the paid shape does not test the payment.
const P = { when: 0.21, paidSkip: 0.3, gateWait: 0.75, fanout: 0.25, partial: 0.06, rare: 0.35, chain: 0.5, older: 0.3, joinAny: 0.5 };

/** A wf/1 document, valid by construction: ids carry no dot, edges point at an earlier node, refs name a node in `after`, the last
 * node is a join. */
function genGraph(r: Rng, size: number): JsonObject {
  const count = Math.max(3, Math.min(20, Math.trunc(size)));
  const nodes: Built[] = [];
  const ids: string[] = [];
  const kinds = new Map<string, string>();
  const fanned: string[] = [];
  let rare = false;
  for (let i = 0; i < count; i += 1) {
    const id = `n${String(i)}`;
    const node: Built = { id, type: "" };
    const isLast = i === count - 1;
    const after = ids.filter((_id, at) => at === ids.length - 1 ? isLast || r.chance(P.chain) : r.chance(P.older));
    if (after.length > 0) node["after"] = after;
    node["type"] = isLast ? "join" : i === 0 ? "agent" : typeAt(r.next());
    const skippable = node["type"] === "agent" || node["type"] === "gate";
    if (skippable && after.length > 0 && r.chance(P.when)) {
      // A gate head reads the gate's closed committed set, so `when` names agent ancestors, whose tape answers carry `verdict`.
      const agentHeads = after.filter((a) => kinds.get(a) === "agent");
      if (agentHeads.length > 0) {
        node["when"] = `out.${r.pick(agentHeads)}.verdict == 'ship'`;
        // The skip ledger's keys are paid on the arm that owes, so they go only on a `when`: an unstyled arm fails the close.
        if (r.chance(P.paidSkip)) node["skip_ok"] = r.chance(0.5);
        // biome-ignore lint/suspicious/noDuplicateElseIf: each r.chance call draws a fresh number
        else if (r.chance(P.paidSkip)) node["alternate_validation"] = r.pick(after);
      }
    }
    if (skippable && node["type"] === "agent") {
      node["goal"] = `goal of ${id}`;
      if (!isLast && r.chance(P.fanout)) {
        node["fanout"] = after.length > 0 && r.chance(0.4)
          ? { goal: "do {item}", items_from: `${r.pick(after)}.items` }
          : { goal: "do {item}", items: Array.from({ length: r.int(3) + 1 }, (_v, k) => `item ${String(k)}`) };
      }
      if (!rare && (r.chance(P.rare) || i === count - 2)) rare = rareKey(r, node, after, fanned);
    } else if (skippable) {
      node["options"] = ["ok", "stop"];
      if (r.chance(1 - P.gateWait)) node["question"] = `hold ${id}?`;
      else node["wait"] = { wait_s: r.int(3) + 1 };
    }
    if (skippable && r.chance(P.partial)) node["after_partial"] = true;
    if (node["type"] === "echo") node["output"] = { echoed: id };
    if (node["type"] === "join") node["keys"] = Object.fromEntries(after.slice(-2).map((a) => [`${a}_n`, `${a}.n`]));
    if (node["type"] === "join") node["wait"] = r.chance(P.joinAny) ? "any" : "terminal";
    if (node["fanout"] !== undefined) fanned.push(id);
    kinds.set(id, node["type"]); ids.push(id); nodes.push(node);
  }
  if (!rare) (nodes[0] as Built)["wake_tier"] = "quiet";
  const graph: Built = { name: "gauntlet", nodes };
  if (r.chance(0.7)) graph["result"] = String(ids.at(-1));
  if (r.chance(0.2)) graph["concurrency"] = r.int(4) + 1;
  return graph as JsonObject;
}

/** One key the library never used. The caller forces the count: census keys alone test what a human already writes. */
function rareKey(r: Rng, node: Built, after: readonly string[], fanned: readonly string[]): boolean {
  const solo = node["fanout"] === undefined;
  const pool: (readonly [string, JsonValue])[] = [
    ["schema", { type: "object", required: ["n"], properties: { n: { type: "string" } } }],
    ["effects", [{ file: `out/${String(node["id"])}.md` }]],
    ["after_partial", true], ["wake_tier", "quiet"], ["shape", "recon"],
    ["retry", { transient: 1 }], ["on_fail", r.pick(["skip", "abort"])],
  ];
  if (node["when"] !== undefined) pool.push(["on_skip", "prune"]);
  if (after.length > 0) {
    pool.push(["inputs", [`${r.pick(after)}.n`]], ["order_only", [r.pick(after)]]);
    const fanAnc = fanned.filter((f) => after.includes(f));
    if (fanAnc.length > 0 && solo) pool.push(["consolidate", { from: r.pick(fanAnc), batch: r.int(3) + 1 }]);
    if (solo) pool.push(["rework", { to: r.pick(after), max_iters: 2 }]);
  }
  const [key, value] = r.pick(pool);
  node[key] = value;
  return true;
}

/** The tape for a graph: one entry per agent, `<node>#k` per fan-out item, a named answer for each holding human gate, with `n`,
 * `verdict` and `items`. */
function genTape(r: Rng, graph: JsonObject): JsonObject {
  const agents: Built = {};
  const gates: Built = {};
  for (const raw of (graph["nodes"] as JsonValue[] | undefined) ?? []) {
    const node = raw as JsonObject;
    const id = String(node["id"]);
    const type = String(node["type"]);
    const answer: JsonObject = { n: id, verdict: "ship", items: ["i0", "i1"] };
    const items = (node["fanout"] as JsonObject | undefined)?.["items"] as JsonValue[] | undefined;
    if (type === "gate" && typeof node["question"] === "string") gates[id] = r.pick((node["options"] as JsonValue[] | undefined) ?? ["ok"]);
    if (type !== "agent") continue;
    if (items === undefined) agents[id] = { answer };
    else items.forEach((item, at) => {
      agents[`${id}#${String(at)}`] = { answer: { ...answer, item } };
    });
  }
  return { node_timeout: 60, agents, gates } as JsonObject;
}

/** One to three defects (delete a key, null, a wrong type, a dangling ref, a duplicate id, a cycle, a broken `when`); always comes
 * back different. */
export function mutateDoc(r: Rng, doc: JsonObject): JsonObject {
  const out = structuredClone(doc) as Built;
  const nodes = ((out["nodes"] as JsonValue[] | undefined) ?? []) as Built[];
  const ids = nodes.map((n) => String(n["id"]));
  const one = (): Built => r.pick(nodes);
  const ops: (() => void)[] = [
    () => { const d = Object.keys(one()).filter((k) => k !== "id" && k !== "type"); if (d.length > 0) delete one()[r.pick(d)]; },
    () => { one()["goal"] = null; },
    () => { one()["after"] = r.pick(ids); },
    () => { one()["after"] = ["nowhere.n"]; },
    () => { const c = structuredClone(nodes[r.int(nodes.length)] as Built); c["id"] = `dup${String(ids.length)}`; nodes.push(c); },
    () => { const o = nodes[r.int(nodes.length)] as Built; const f = nodes[0] as Built; f["after"] = [String(o["id"])]; o["after"] = [String(f["id"])]; },
    () => { one()["when"] = "out.. == "; },
    () => { one()["type"] = "wizard"; },
  ];
  for (let k = 0, rounds = r.int(3) + 1; k < rounds; k += 1) r.pick(ops)();
  if (canonical(out) === canonical(doc)) (nodes[0] as Built)["type"] = "__mutated__";
  return out as JsonObject;
}

/** The shrunk document, plus what it cost: `evals` is the cap spent, `capped` says it bound. */
type Shrunk = { readonly doc: JsonObject; readonly evals: number; readonly capped: boolean };

/** Greedy document shrinker: adopt the first candidate that still fails until a pass helps nothing; `stillFails` is expensive, so
 * evals are capped and cached by canonical bytes. */
export function shrinkDoc(doc: JsonObject, stillFails: (d: JsonObject) => boolean, maxEvals = 200): Shrunk {
  let best = structuredClone(doc) as Built;
  const asked = new Map<string, boolean>();
  let evals = 0;
  let capped = false;
  const fails = (cand: Built): boolean | undefined => {
    const key = canonical(cand);
    if (!asked.has(key) && evals < maxEvals) { evals += 1; asked.set(key, stillFails(cand as JsonObject)); }
    if (!asked.has(key)) capped = true;
    return asked.get(key);
  };
  search: for (;;) {
    for (const cand of moves(best)) {
      const answer = fails(cand);
      if (answer === undefined) break search;
      if (answer) { best = cand; continue search; }
    }
    return { doc: best as JsonObject, evals, capped };
  }
  return { doc: best as JsonObject, evals, capped };
}
export function canonical(v: JsonValue): string { // sorted-key JSON: the cache's identity, one doc two ways
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, item]) => `${JSON.stringify(k)}:${canonical(item as JsonValue)}`).join(",")}}`;
}
/** The documents one greedy step away, biggest cut first: a node, then a key, then a smaller value. */
function* moves(doc: Built): Generator<Built> {
  const nodes = (doc["nodes"] as JsonValue[] | undefined) ?? [];
  const list = Array.isArray(nodes) ? nodes : [];
  for (let at = 0; at < list.length - 1; at += 1) {
    const gone = structuredClone(doc);
    const dropped = (((gone["nodes"] as JsonValue[] | undefined) ?? []) as Built[]).splice(at, 1)[0] as Built;
    yield rewire(gone, String(dropped["id"]));
  }
  const sites: (readonly [number, string])[] = Object.keys(doc).filter((k) => k !== "nodes").map((k) => [-1, k]);
  list.forEach((raw, at) => {
    sites.push(...Object.keys(raw as Built).filter((k) => k !== "id" && k !== "type").map((k) => [at, k] as const));
  });
  for (const [at, key] of sites) {
    const gone = structuredClone(doc);
    if (at === -1) delete gone[key];
    else delete ((gone["nodes"] as JsonValue[])[at] as Built)[key];
    yield gone;
  }
  for (const [path, smaller] of reductions(doc)) {
    const next = structuredClone(doc);
    let holder: Built = next;
    for (const step of path.slice(0, -1)) holder = holder[step] as Built;
    holder[path[path.length - 1] as string] = smaller;
    yield next;
  }
}
function rewire(doc: Built, id: string): Built {
  for (const node of ((doc["nodes"] as JsonValue[] | undefined) ?? []) as Built[]) {
    const kept = Array.isArray(node["after"]) ? node["after"].filter((a) => String(a) !== id) : undefined;
    if (kept !== undefined && kept.length > 0) node["after"] = kept;
    if (kept !== undefined && kept.length === 0) delete node["after"];
    for (const key of ["keys", "inputs", "consolidate", "when", "rework", "on_fail", "alternate_validation"]) {
      const v = node[key];
      if (v !== undefined && (typeof v === "string" ? v === id || v.startsWith(`${id}.`) : canonical(v).includes(`"${id}"`))) delete node[key];
    }
  }
  if (String(doc["result"]) === id) delete doc["result"];
  return doc;
}

/** Every one-step value reduction as `[path, smaller]`; `id` and `type` are left alone, identity and kind. */
function* reductions(v: JsonValue, path: readonly string[] = []): Generator<[readonly string[], JsonValue]> {
  if (Array.isArray(v)) {
    if (path.length > 1 && v.length > 1) yield [path, v.slice(0, -1)];
    for (const [at, item] of v.entries()) yield* reductions(item, [...path, String(at)]);
  } else if (v !== null && typeof v === "object") {
    for (const [key, item] of Object.entries(v)) yield* reductions(item as JsonValue, [...path, key]);
  } else if (path.length > 1 && path[path.length - 1] !== "id" && path[path.length - 1] !== "type") {
    if (typeof v === "string" && v !== "") yield [path, ""];
    if (typeof v === "number" && v !== 0) yield [path, 0];
    if (typeof v === "boolean") yield [path, !v];
  }
}

/** One wave over a generated graph, every checkpoint table fed what it legally holds: records, live children, rows, plans, drain,
 * cells and paid meters. */
export function genWave(r: Rng, size: number): { readonly wire: ReadonlyMap<NodeId, JsonObject>; readonly wave: WaveState } {
  const source = genGraph(r, size);
  const graph = toGraph(source);
  const wire = wireNodesOf(source);
  const records = new Map<NodeId, NodeRecord>();
  const live = new Map<string, LiveChild>();
  const rows = new Map<NodeId, Map<number, FanoutItem>>();
  const plans = new Map<NodeId, FanoutResolution>();
  const drain = new Map<NodeId, DrainWindow>();
  const cells = new Map<NodeId, Cell>();
  const paid = new Map<NodeId, Paid>();
  const stamp = (id: NodeId) => stampOf(efp(wire, wire.get(id) as JsonObject));
  const death = () => ({ errorClass: r.pick(["timeout", "crashed", "transport", "unknown"] as const), error: "reference prose" });
  let dispatched = 0;
  for (const node of graph.nodes) {
    const id = node.id;
    if (r.chance(0.5)) {
      const status = r.pick(["done", "done", "partial", "failed", "skipped"] as const);
      const output: JsonValue = { n: String(id), verdict: "ship", items: ["i0", "i1"], at: r.int(1_000_000) };
      const st = stamp(id);
      if (status === "done") records.set(id, { status, output, ...st });
      else if (status === "partial") records.set(id, { status, output, ...death(), ...st, remaining: r.chance(0.5) ? [] : ["next step"] });
      else if (status === "failed") records.set(id, { status, ...death(), ...st, attempts: r.int(3) + 1 });
      else records.set(id, { status, ...death(), ...st, ...(r.chance(0.5) ? { caughtError: "absorbed", caughtErrorClass: "timeout" } : {}) });
    }
    if (r.chance(0.2)) paid.set(id, { spend: r.int(40), attempts: r.int(3) + 1 });
    const key = (index: number): ChildKey => spawnKeyOf(id, index);
    if (node.type === "gate") {
      if (r.chance(0.25)) addLive({ live }, { kind: "gate", node, childKey: key(0) });
      continue;
    }
    if (node.type !== "agent") continue;
    if (node.fanout !== undefined) {
      const declared = ((wire.get(id) as JsonObject)["fanout"] as JsonObject)["items"] as JsonValue[] | undefined;
      const width = Math.max(declared === undefined ? 1 : declared.length, 1);
      for (let at = 0; at < width; at += 1) if (r.chance(0.5)) addLive({ live }, { kind: "item", node, index: at, childKey: key(at) });
      if (r.chance(0.7)) {
        const mine = rowsOf({ rows }, id);
        for (let at = 0; at < width; at += 1) {
          if (!r.chance(0.6)) continue;
          const item = `item ${String(at)}`;
          const kind = r.int(4);
          mine.set(at, kind === 0 ? { kind: "child", item, status: "done", output: { n: "row" }, attempts: 1, served_model: "m", served_provider: "p" }
            : kind === 1 ? { kind: "child", item, status: "failed", errorClass: "timeout", error: "died at the wall" }
            : kind === 2 ? { kind: "cancelled", item, error: "stopped before launch" }
            : { kind: "drain-cancelled", item, error: "killed in the drain",
                cancelEvidence: { log_bytes: r.int(4096), work_files: r.int(4), agent_visible_output: r.chance(0.5) },
                ...(r.chance(0.5) ? { output: { n: "at-cancel" }, remaining: ["one step"] } : {}) });
        }
        if (mine.size === 0) rows.delete(id);
      }
      if (r.chance(0.5)) {
        const widthPlan = r.int(3) + 1;
        plans.set(id, r.chance(0.2) ? { fail: "fanout_empty" }
          : { total: widthPlan, stopStartingAt: r.chance(0.5) ? widthPlan : undefined, items: Array.from({ length: widthPlan }, (_v, k) => `${String(id)} item ${String(k)}`) });
      }
      if (r.chance(0.5)) drain.set(id, { deadlineMs: (r.chance(0.5) ? 1_700_000_060_000 : 1_700_000_000_000) + r.int(60_000) });
      dispatched += width;
    } else if (node.consolidate !== undefined) {
      for (let at = 0; at < 3; at += 1) if (r.chance(0.4)) addLive({ live }, { kind: "batch", node, index: at, childKey: key(at) });
      const planned = r.chance(0.3) ? [{ batch: 1, items: [0, 1].slice(0, r.int(2) + 1) }] : [];
      cells.set(id, { fan: node.consolidate.from, partner: id, batch: r.int(3) + 1, dispatched, next: planned.length + 1,
        pending: r.chance(0.3) && dispatched > 0 ? [dispatched - 1] : [], planned,
        finals: planned.map((p) => ({ batch: p.batch, items: p.items, status: "done" as const, claimed_consolidated: 2 })),
        inflight: r.int(2), inputs: "## Inputs\n\n- frozen text", disabled: r.chance(0.2) });
    } else if (r.chance(0.25)) addLive({ live }, { kind: "agent", node, childKey: key(0) });
  }
  return {
    wire,
    wave: {
      graph, records, live, rows, plans, drain, cells, paid,
      ...(r.chance(0.2) ? { aborted: `node '${String(graph.nodes[0]?.id ?? "n0")}' died on its wall` } : {}),
      ...(r.chance(0.1) && graph.nodes[0] !== undefined ? { abortedTail: new Set([graph.nodes[0].id]) } : {}),
      ...(r.chance(0.1) ? { stopped: true } : {}),
    },
  };
}
