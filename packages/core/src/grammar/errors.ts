import { jsonErrorPlace } from "../json.ts";
import type { Graph, JsonObject, JsonValue, NodeId, NonEmpty } from "./types.ts";

export type GraphError = {
  readonly node: NodeId | JsonValue | null;
  readonly field: string;
  readonly msg: string;
};

export type GraphWarning = GraphError;

export function graphErrorAddress(row: GraphError): string {
  return row.node === null ? "graph" : `node ${row.node}`;
}

export function graphErrorRow(row: GraphError): string {
  return `${graphErrorAddress(row)}: ${row.field}: ${row.msg}`;
}

export type Route = { readonly provider: string | null; readonly model: string | null };

export type ResolvedRoutes = Partial<Record<NodeId, { readonly requested: Route; readonly resolved: Route }>>;

export type ValidateResult =
  | {
      readonly ok: true;
      readonly graph: Graph;
      readonly document: JsonObject;
      readonly baked: JsonObject;
      readonly resolvedRoutes: ResolvedRoutes;
      readonly warnings: readonly (string | GraphWarning)[];
    }
  | { readonly ok: false; readonly errors: NonEmpty<GraphError> };

/** The door itself faulted, so no verdict is written. */
export class DoorFault extends Error {
  override readonly name = "DoorFault";
}

export const MAX_GRAPH_BYTES = 1_048_576;

export function graphCeilingRefusal(name: string, bytes: number): string | undefined {
  return bytes > MAX_GRAPH_BYTES ? `the graph file ${name} exceeds ${String(MAX_GRAPH_BYTES)} bytes` : undefined;
}

/** The refusal of a text that is not JSON; with the text at hand the place is named, since the parser's own words name none. */
export function unreadableJsonRefusal(path: string, error: unknown, text?: string): string {
  const said = error instanceof Error ? error.message : String(error);
  if (text === undefined) return `${path} is not valid JSON: ${said}`;
  const { line, column } = jsonErrorPlace(text);
  return `${path} is not valid JSON: line ${String(line)}, column ${String(column)}: ${said}`;
}
