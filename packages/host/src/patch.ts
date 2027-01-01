import * as Result from "effect/Result";
import { withValues, type Run } from "@weefco/weef-core";
import { isObject, type Json } from "./json.ts";
import { Refused } from "./refused.ts";
import { valuesIn } from "./values.ts";

/** The graph of a run, to be changed or saved. Its texts have their values, so its contract no longer requires any; the defaults stay
 *  for a text that is still to come. */
export function graphOf({ launch: { graph } }: Run): Json {
  const { run_context: contract, ...rest } = graph as Json;
  const defaults = isObject(contract) ? contract["defaults"] : undefined;
  return defaults === undefined ? rest : { ...rest, run_context: { defaults } };
}

/** The graph of a run, to be saved: the run's own `values` are in the context that the steps share too, as they are in the steps, so
 *  that it starts with others or with none. */
export function graphToSave(run: Run, values: unknown): Json {
  const graph = graphOf(run);
  const shared = graph["defaults"];
  return isObject(shared) ? { ...graph, defaults: withValues(shared as Parameters<typeof withValues>[0], valuesIn(graph, values) as Readonly<Record<string, string>>) } : graph;
}

export function patched(run: Run, patch: unknown): Result.Result<Json, Refused> {
  if (!isObject(patch)) return Result.fail(new Refused("a patch is an object"));
  const strange = Object.keys(patch).filter((key) => key !== "nodes" && key !== "name");
  if (strange.length > 0) return Result.fail(new Refused(`a patch has 'nodes' and 'name', and not ${strange.join(", ")}`));
  const { nodes = {}, name } = patch;
  if (!isObject(nodes) || (Object.keys(nodes).length === 0 && name === undefined)) {
    return Result.fail(new Refused("a patch names a step and its changed fields, or another name"));
  }
  const graph = structuredClone(graphOf(run)) as Json & { readonly nodes: readonly Json[] };
  const unknown = Object.keys(nodes).filter((id) => !graph.nodes.some((node) => node["id"] === id));
  if (unknown.length > 0) {
    return Result.fail(new Refused(`the graph has no step ${unknown.join(", ")}: a patch edits steps, and a whole graph puts them in`));
  }
  const steps = graph.nodes.map((node): Result.Result<Json, Refused> => {
    const id = String(node["id"]);
    const change = nodes[id];
    if (change === undefined) return Result.succeed(node);
    if (!isObject(change) || Object.keys(change).length === 0) return Result.fail(new Refused(`the patch of ${id} is no object of fields`));
    if ("id" in change) return Result.fail(new Refused(`a patch cannot change the id of ${id}`));
    return Result.succeed(Object.fromEntries(Object.entries({ ...node, ...change }).filter(([, value]) => value !== null)));
  });
  return Result.map(Result.all(steps), (readonly) => ({
    ...graph, ...(name === undefined ? {} : { name }),
    nodes: readonly,
  }));
}
