import { isJsonObject } from "../json.ts";
import { DEFAULT_SHAPE, SHAPE_PRESETS, SINGLE_CALL, SINGLE_CALL_PRESET, shapePreset } from "./types.ts";
import { declaredNonNull, hasKey, isNum, isStr } from "./wire.ts";

/** The ids in a node's `after`. A member that is no string is left out: `parse` names that defect. */
export function afterIds(node: unknown): readonly string[] {
  const deps = isJsonObject(node) ? node["after"] : undefined;
  return Array.isArray(deps) ? deps.filter(isStr) : [];
}

/** `found` false means the walk ran out of graph, so `seen` IS the complete closure and may be kept;
 *  true means `seen` is only what lay before the answer. */
function ancestorsTo(
  seeds: Iterable<string>,
  parents: ReadonlyMap<string, readonly string[]>,
  declaredIds: ReadonlySet<string>,
  stopAt: string,
): { readonly seen: Set<string>; readonly found: boolean } {
  const seen = new Set<string>();
  const stack = [...seeds];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id) || !declaredIds.has(id)) continue;
    if (id === stopAt) return { seen, found: true };
    seen.add(id);
    stack.push(...(parents.get(id) ?? []));
  }
  return { seen, found: false };
}

/** The two readings part on a twice-declared id: THIS node's own `after` list, or the id-keyed parent map. */
type AncestryReading = "own" | "requires";

/** `complete` holds a closure only for a walk that ran out of graph to answer NO; `hits` holds ids answered YES. */
type AncestryMemo = {
  complete: Partial<Record<AncestryReading, Set<string>>>;
  hits: Partial<Record<AncestryReading, Set<string>>>;
};

type AncestryIndex = {
  /** Is `target` upstream of `node`, walked from the `after` list this node declares? */
  upstreamOf(node: unknown, target: string): boolean;
  /** The same question on the id-keyed parent-map reading: the only one that changes on a twice-declared id. */
  requiresUpstreamOf(node: unknown, target: string): boolean;
};

/** The ancestry index the grammar's rules read: built once over a graph's node list, one memory per node object. */
export function ancestryIndexOf(nodes: Iterable<unknown>): AncestryIndex {
  const declaredIds = new Set<string>();
  for (const node of nodes) {
    if (isJsonObject(node) && isStr(node["id"])) declaredIds.add(node["id"]);
  }
  // id -> the node's `after` deps that name a declared id, last writer wins, self-edges kept.
  const parentMap = new Map<string, readonly string[]>();
  for (const node of nodes) {
    if (!isJsonObject(node) || !isStr(node["id"])) continue;
    parentMap.set(node["id"], afterIds(node).filter((dep) => declaredIds.has(dep)));
  }
  const memos = new WeakMap<object, AncestryMemo>();
  const asked = (node: Readonly<Record<string, unknown>>, reading: AncestryReading, target: string): boolean => {
    let memo = memos.get(node);
    if (memo === undefined) {
      memo = { complete: {}, hits: {} };
      memos.set(node, memo);
    }
    const complete = memo.complete[reading];
    if (complete !== undefined) return complete.has(target);
    if (memo.hits[reading]?.has(target) === true) return true;
    const ownAfterSeeds = afterIds(node);
    const id = node["id"];
    const parentMapSeeds = isStr(id) ? (parentMap.get(id) ?? []) : [];
    const seeds = reading === "requires" && parentMapSeeds.length > 0 ? parentMapSeeds : ownAfterSeeds;
    const ask = ancestorsTo(seeds, parentMap, declaredIds, target);
    if (!ask.found) {
      memo.complete[reading] = ask.seen;
      return false;
    }
    const hits = memo.hits[reading] ?? new Set<string>();
    hits.add(target);
    memo.hits[reading] = hits;
    return true;
  };
  return {
    upstreamOf: (node: unknown, target: string): boolean => isJsonObject(node) && asked(node, "own", target),
    requiresUpstreamOf: (node: unknown, target: string): boolean => isJsonObject(node) && asked(node, "requires", target),
  };
}

/** The ids the topological walk leaves waiting, in declaration order; a SELF-EDGE counts as the cycle it is. */
export function cycleNodes(nodes: Iterable<unknown>, declaredIds: ReadonlySet<string>): string[] {
  const waiting = new Map<string, number>();
  const waitedOnBy = new Map<string, string[]>();
  for (const id of declaredIds) {
    waiting.set(id, 0);
    waitedOnBy.set(id, []);
  }
  for (const node of nodes) {
    if (!isJsonObject(node) || !isStr(node["id"])) continue;
    const id = node["id"];
    for (const dep of afterIds(node)) {
      if (!declaredIds.has(dep)) continue; // an `after` naming no node is another rule's row
      waiting.set(id, (waiting.get(id) ?? 0) + 1);
      waitedOnBy.get(dep)?.push(id);
    }
  }
  const queue = [...waiting].filter(([, count]) => count === 0).map(([id]) => id);
  while (queue.length > 0) {
    for (const child of waitedOnBy.get(queue.pop() as string) ?? []) {
      const left = (waiting.get(child) ?? 0) - 1;
      waiting.set(child, left);
      if (left === 0) queue.push(child);
    }
  }
  return [...waiting].filter(([, count]) => count > 0).map(([id]) => id);
}

/** `ceiling` is what the defaults bake writes into a node that carries no cap; `floor` is the last rung,
 *  which the lane-wall law still reads. */
type LaneCap = {
  readonly ceiling: number | undefined;
  readonly floor: number | undefined;
};

/** A `defaults` cap present as `null` is the graph declining that cap: the write reads PRESENCE and writes
 *  nothing, while the wall falls through to the floor. */
export function laneCeiling(
  node: Readonly<Record<string, unknown>>,
  defaults: unknown,
  key: "max_turns" | "timeout",
): LaneCap {
  const positive = (v: unknown): number | undefined => (isNum(v) && v > 0 ? v : undefined);
  const own = positive(declaredNonNull(node, key));
  if (own !== undefined) return { ceiling: own, floor: undefined };
  if (node["mode"] === SINGLE_CALL) return { ceiling: SINGLE_CALL_PRESET[key], floor: undefined };
  // A named shape wins on its own preset alone: neither the defaults nor the floor may add a ceiling.
  if (hasKey(node, "shape") && node["shape"] !== null) {
    return { ceiling: positive(shapePreset(node["shape"])?.[key]), floor: undefined };
  }
  // The floor belongs to the author who declared no shape; a `shape: null` declines it for the WRITE alone.
  const floor = positive(SHAPE_PRESETS[DEFAULT_SHAPE][key]);
  if (isJsonObject(defaults) && hasKey(defaults, key)) {
    return { ceiling: positive(declaredNonNull(defaults, key)), floor };
  }
  return { ceiling: hasKey(node, "shape") ? undefined : floor, floor };
}

/** The ids reachable from `starts` along `edges`, the starts included. */
function reach(starts: Iterable<string>, edges: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set(starts);
  for (const id of seen) for (const next of edges.get(id) ?? []) seen.add(next);
  return seen;
}

/** id -> the nodes that name it in `after`. */
function childrenOf(nodes: Iterable<Readonly<Record<string, unknown>>>): Map<string, readonly string[]> {
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    const id = node["id"];
    if (!isStr(id)) continue;
    for (const dep of afterIds(node)) {
      const known = children.get(dep);
      if (known === undefined) children.set(dep, [id]);
      else known.push(id);
    }
  }
  return children;
}

/** Every node that waits, directly or not, for one of `ids`. */
export function waitersOn(ids: readonly string[], nodes: Iterable<Readonly<Record<string, unknown>>>): ReadonlySet<string> {
  const children = childrenOf(nodes);
  return reach(ids.flatMap((id) => children.get(id) ?? []), children);
}

export type LaneWalls = {
  /** The highest wall of any lane, in seconds; undefined when no lane has one. */
  readonly maxWall: number | undefined;
  /** Whether any lane with a wall waits below `id`. One walk answers it for every node of the graph. */
  anyBelow(id: string): boolean;
  /** The lanes with a wall that wait below `id`, each with its wall in seconds. A walk for each call. */
  below(id: string): (readonly [lane: string, wall: number])[];
};

/** Only a kind that spawns a child has a wall; a node with no type is the implicit agent here. */
export function laneWallsOf(nodes: readonly Readonly<Record<string, unknown>>[], defaults: unknown): LaneWalls {
  const walls = new Map<string, number>();
  const parents = new Map<string, readonly string[]>();
  const children = childrenOf(nodes);
  for (const node of nodes) {
    const id = node["id"];
    if (!isStr(id)) continue;
    parents.set(id, afterIds(node));
    if (node["type"] !== undefined && node["type"] !== "agent") continue;
    const { ceiling, floor } = laneCeiling(node, defaults, "timeout");
    const wall = ceiling ?? floor;
    if (wall !== undefined) walls.set(id, wall);
  }
  let aboveAnyLane: Set<string> | undefined;
  return {
    maxWall: walls.size > 0 ? Math.max(...walls.values()) : undefined,
    anyBelow: (id) => (aboveAnyLane ??= reach(walls.keys(), parents)).has(id),
    below: (id) => [...reach([id], children)].flatMap((lane) => {
      const wall = lane === id ? undefined : walls.get(lane);
      return wall === undefined ? [] : [[lane, wall] as const];
    }),
  };
}
