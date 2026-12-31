// The stored bytes the fingerprints are defined over: a parsed `when` cannot reproduce the wire string.
import type { JsonObject, NodeId } from "../grammar/types.ts";
import { nodeId } from "../grammar/wire.ts";
import type { WireNodes } from "./fingerprint.ts";
import { isJsonObject } from "../json.ts";

export function wireNodesOf(raw: JsonObject): WireNodes {
  const nodes = raw["nodes"];
  if (!Array.isArray(nodes)) throw new Error("admit: the graph has no node list");
  const wire = new Map<NodeId, JsonObject>();
  for (const raw of nodes) {
    if (!isJsonObject(raw)) throw new Error("admit: a node is not an object");
    const id = raw["id"];
    if (typeof id !== "string") throw new Error("admit: a node has no string id");
    wire.set(nodeId(id), raw);
  }
  return wire;
}
