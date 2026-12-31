// How a path such as `plan.items.0.name` is read off what the steps answered.
import { readRef } from "../grammar/refs.ts";
import type { ReadOut } from "../grammar/when.ts";
import { nodeId } from "../grammar/wire.ts";
import { isJsonObject } from "../json.ts";
import { served } from "./state.ts";
import type { JsonObject, JsonValue, Node, NodeId, Ref } from "../grammar/types.ts";

/** What `resolveRef` returns where an absent path must be told apart from a stored `null`. */
export const MISSING = Symbol("missing");

/** The item rows a committed fan-out output carries; `undefined` for a record that carries none, against
 *  the empty list of a wave that served nothing. The one reader of the row key.
 */
export function itemRowsOf(output: JsonValue | undefined): readonly JsonValue[] | undefined {
  if (!isJsonObject(output)) return undefined;
  const rows = output["all_results"];
  return Array.isArray(rows) ? rows : undefined;
}

export function servedItemAnswers(output: JsonValue | undefined): JsonValue[] | undefined {
  return itemRowsOf(output)?.filter((row): row is JsonObject => isJsonObject(row) && served(row.status))
    .map((row) => row.output ?? null);
}

/** The graph's node list never changes once the door has frozen it, so its indexes are kept beside it. */
const fansOfNodes = new WeakMap<readonly Node[], ReadonlySet<NodeId>>();
const idsOfNodes = new WeakMap<readonly Node[], ReadonlySet<NodeId>>();

/** The steps whose record is a wave's: an ordinary answer may hold `all_results` too, so only the graph tells. */
export function fansOf(nodes: readonly Node[]): ReadonlySet<NodeId> {
  const known = fansOfNodes.get(nodes);
  if (known !== undefined) return known;
  const fans: ReadonlySet<NodeId> = new Set(nodes.flatMap((node) => node.type === "agent" && node.fanout !== undefined ? [node.id] : []));
  fansOfNodes.set(nodes, fans);
  return fans;
}

/** The node ids a path may start with: every id the graph declares, so a dotted id is read whole. */
export function idsOf(nodes: readonly Node[]): ReadonlySet<NodeId> {
  const known = idsOfNodes.get(nodes);
  if (known !== undefined) return known;
  const ids: ReadonlySet<NodeId> = new Set(nodes.map((node) => node.id));
  idsOfNodes.set(nodes, ids);
  return ids;
}

/** `plan.items.0.name` walks `outputs[plan]` by dotted path: dict keys and list indices from the
 *  end; a null value resolves to null, and only an absent step is `MISSING`. */
export function resolveRef(outputs: ReadonlyMap<NodeId, JsonValue>, ref: Ref, fans: ReadonlySet<NodeId>, ids: ReadonlySet<string>): JsonValue | typeof MISSING {
  const reading = readRef(String(ref), ids);
  return walk(outputs, reading.head, reading.path, fans);
}

/** The committed outputs as a `when` reads them, where an absent path and a stored `null` are alike. */
export function readOut(outputs: ReadonlyMap<NodeId, JsonValue>, fans: ReadonlySet<NodeId>, ids: ReadonlySet<string>): ReadOut {
  return (path) => {
    if (path.length === 0) return Object.fromEntries(outputs);
    const reading = readRef(path.join("."), ids);
    const value = walk(outputs, reading.head, reading.path, fans);
    return value === MISSING ? null : value;
  };
}

function walk(outputs: ReadonlyMap<NodeId, JsonValue>, head: string, path: readonly string[], fans: ReadonlySet<NodeId>): JsonValue | typeof MISSING {
  if (!outputs.has(head as NodeId)) return MISSING;
  let cur = outputs.get(head as NodeId) as JsonValue;
  let at = 0;
  if (path[0] === "items" && fans.has(head as NodeId) && !(isJsonObject(cur) && cur["items"] !== undefined)) {
    const derived = servedItemAnswers(cur);
    if (derived !== undefined) {
      cur = derived;
      at = 1;
    }
  }
  for (const part of path.slice(at)) {
    if (Array.isArray(cur)) {
      if (!/^[+-]?\d+(?:_\d+)*$/.test(part)) return MISSING;
      const index = Number(part.replaceAll("_", ""));
      const next = cur[index < 0 ? cur.length + index : index];
      if (next === undefined) return MISSING;
      cur = next;
    } else if (cur !== null && typeof cur === "object") {
      const key = part;
      if (!Object.hasOwn(cur, key)) return MISSING;
      cur = (cur as Readonly<Record<string, JsonValue>>)[key] as JsonValue;
    } else {
      return MISSING;
    }
  }
  return cur;
}

/** The head of a ref as the node id the run's record and output maps are keyed by. */
export function refNodeId(ref: Ref, ids: ReadonlySet<string>): NodeId {
  return nodeId(readRef(String(ref), ids).head);
}
