import { nodeId } from "../grammar/wire.ts";
import { MISSING, resolveRef } from "./resolve.ts";
import type { JsonValue, Node, NodeId } from "../grammar/types.ts";
import {
  hasRemaining, leftLiveDescendants, recordHarvest, settled, settledClean,
  type Harvest, type NodeRecord, type ReadStatus, type Settled,
} from "./state.ts";

export type Outputs = ReadonlyMap<NodeId, JsonValue>;

function afterDeps(node: Node): readonly NodeId[] {
  return node.after ?? [];
}

/** The sequencing edges, each also an `after` dep. An echo has no scheduling seam. */
export function orderOnlyOf(node: Node): readonly NodeId[] {
  return "order_only" in node ? node.order_only ?? [] : [];
}

/** Every id a step waits on before it may start: the order edges and the hard data edges alike. */
export function waitsOn(node: Node): readonly NodeId[] {
  const declared = "requires" in node ? node.requires : undefined;
  return declared === undefined ? afterDeps(node)
    : [...afterDeps(node), ...Object.keys(declared).map(nodeId)];
}

function afterPartial(node: Node): boolean {
  return "after_partial" in node && node.after_partial === true;
}

/** A `partial` is NOT `done` — only `after_partial` or a producer release consumes it. */
function depSatisfied(state: ReadStatus | undefined, allowPartial: boolean): boolean {
  if (state === "partial") return allowPartial;
  return state === "done" || state === "skipped";
}

/** Ids that can never commit — `failed`, or `pending` behind a dead DATA edge. A dead `order_only`
 *  edge never kills: that is exactly what the splice removes. */
function deadSet(nodes: readonly Node[], states: ReadonlyMap<NodeId, ReadStatus>, byId: Map<NodeId, Node>): Set<NodeId> {
  const memo = new Map<NodeId, boolean>();
  const dead = (id: NodeId): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    memo.set(id, false);
    let value = states.get(id) === "failed";
    if (!value && (states.get(id) ?? "pending") === "pending" && byId.has(id)) {
      const node = byId.get(id) as Node;
      const splices = new Set(orderOnlyOf(node));
      value = afterDeps(node).filter((dep) => !splices.has(dep)).some(dead);
    }
    memo.set(id, value);
    return value;
  };
  return new Set(nodes.filter((node) => dead(node.id)).map((node) => node.id));
}

type ReleaseLaw = {
  readonly depsOk: (node: Node) => boolean;
  readonly depsRes: (node: Node) => boolean;
  /** The steps of its `after` that hold a step back now. */
  readonly holdsBack: (node: Node) => readonly NodeId[];
};

export function releaseLaw(
  nodes: readonly Node[],
  states: ReadonlyMap<NodeId, ReadStatus>,
  released: ReadonlySet<NodeId> = new Set(),
): ReleaseLaw {
  const byId = new Map<NodeId, Node>(nodes.map((node) => [node.id, node]));
  const state = (id: NodeId): ReadStatus | undefined => states.get(id);
  const dead = deadSet(nodes, states, byId);
  // Its answers are never kept between questions: a plan commits to `states` and asks again before it
  // builds a new law, so a kept answer would hold back an agent that may now run.
  const orderOk = (id: NodeId): boolean => {
    const reached = new Set([id]);
    for (const at of reached) {
      if (settledClean(state(at))) continue;
      if (!dead.has(at)) return false;
      for (const dep of orderOnlyOf(byId.get(at) as Node)) reached.add(dep);
    }
    return true;
  };
  const edgeOk = (node: Node, dep: NodeId): boolean =>
    orderOnlyOf(node).includes(dep)
      ? orderOk(dep)
      : depSatisfied(state(dep), afterPartial(node) || released.has(dep));
  return {
    depsOk: (node) => afterDeps(node).every((dep) => edgeOk(node, dep)),
    holdsBack: (node) => afterDeps(node).filter((dep) => node.type === "join" ? !settled(state(dep)) : !edgeOk(node, dep)),
    depsRes: (node) => afterDeps(node).every(
      (dep) => settled(state(dep)) || (orderOnlyOf(node).includes(dep) && orderOk(dep)),
    ),
  };
}

/** A node whose `after` deps are ALL skipped is itself skipped — terminal, not a failure — except
 *  one a FAILED dep named as its `on_fail`; mutates `states` and returns the newly derived. */
export function pruneStates(nodes: readonly Node[], states: Map<NodeId, ReadStatus>): Node[] {
  const byId = new Map<NodeId, Node>(nodes.map((node) => [node.id, node]));
  const derived = new Set<Node>();
  for (;;) {
    let changed = false;
    for (const node of nodes) {
      const deps = afterDeps(node);
      if (deps.length === 0 || (states.get(node.id) ?? "pending") !== "pending") continue;
      if (!deps.every((dep) => states.get(dep) === "skipped")) continue;
      const rescued = deps.some((dep) => {
        const parent = byId.get(dep);
        return parent !== undefined && "on_fail" in parent && parent.on_fail === node.id;
      });
      if (rescued) continue;
      states.set(node.id, "skipped");
      derived.add(node);
      changed = true;
    }
    if (!changed) return [...derived];
  }
}

/** The ONE exception to the partial-blocks-descendant rule — a producer-declared answer-only agent
 *  (shape recon|review, no `repo`, no `publishes`) with an EMPTY `remaining` tail. */
export function releasedPartials(
  nodes: readonly Node[],
  states: ReadonlyMap<NodeId, ReadStatus>,
  records: ReadonlyMap<NodeId, NodeRecord>,
): Set<NodeId> {
  const released = new Set<NodeId>();
  for (const node of nodes) {
    if (states.get(node.id) !== "partial" || node.type !== "agent") continue;
    if (node.shape !== "recon" && node.shape !== "review") continue;
    if (node.repo !== undefined || node.publishes === true) continue;
    const record = records.get(node.id);
    if (record === undefined || hasRemaining(record)) continue;
    if (leftLiveDescendants(record)) continue;
    if (blockingDeclaredStatus(recordHarvest(record))) continue;
    released.add(node.id);
  }
  return released;
}

/** `harvest_policy: validate`: a child that answered in full — schema declared, empty `remaining`,
 *  no blocking status — and then died ends its step `done`. */
export function applyHarvestPolicy(node: Node, settled: Settled): Settled {
  if (node.type !== "agent" || node.harvest_policy !== "validate" || settled.status !== "partial") return settled;
  const full = Object.keys(node.schema ?? {}).length > 0
    && settled.remaining?.length === 0
    && !blockingDeclaredStatus(settled.harvest);
  return full ? { ...settled, status: "done" } : settled;
}

/** The stripped declaration must be IN the non-blocking set, so anything outside it blocks — the empty and
 *  the whitespace-only one included, which only an off-disk record keeps. */
export function blockingDeclaredStatus(harvest: Harvest | undefined): boolean {
  const declared = harvest?.declaredStatus;
  return typeof declared === "string"
    && !["done", "ok", "success", "pass"].includes(declared.trim().toLowerCase());
}

export function unmetPartial(
  node: Node,
  states: ReadonlyMap<NodeId, ReadStatus>,
  released: ReadonlySet<NodeId>,
): NodeId[] {
  if (afterPartial(node)) return [];
  const splices = new Set(orderOnlyOf(node));
  return afterDeps(node).filter(
    (dep) => !splices.has(dep) && states.get(dep) === "partial" && !released.has(dep),
  );
}

/** Committed ancestor outputs are the only proof, and `null` and absent both count as unmet; without
 *  `after_partial`, an ancestor harvested on its death is unmet too. */
export function unmetRequires(
  node: Node,
  outputs: Outputs,
  provenance: ReadonlyMap<NodeId, boolean>,
  fans: ReadonlySet<NodeId>,
): string[] {
  const declared = "requires" in node ? node.requires : undefined;
  if (declared === undefined) return [];
  const missing: string[] = [];
  for (const [ancestor, paths] of Object.entries(declared)) {
    if (paths === undefined) continue;
    if (provenance.get(ancestor as NodeId) === true && !afterPartial(node)) missing.push(`${ancestor}.harvested`);
    for (const path of paths) {
      const ref = `${ancestor}.${path}`;
      // The key is a node id and no path, so nothing else in the graph can be meant.
      const value = resolveRef(outputs, ref, fans, new Set([ancestor]));
      if (value === MISSING || value === null) missing.push(ref);
    }
  }
  return missing;
}
