import * as Result from "effect/Result";
import type { Run } from "@weefco/weef-core";
import { isObject, type Json } from "./json.ts";
import { Refused } from "./refused.ts";

export function patched(run: Run, patch: unknown): Result.Result<Json, Refused> {
  if (!isObject(patch)) return Result.fail(new Refused("a patch is an object"));
  const strange = Object.keys(patch).filter((key) => key !== "nodes" && key !== "name");
  if (strange.length > 0) return Result.fail(new Refused(`a patch has 'nodes' and 'name', and not ${strange.join(", ")}`));
  const { nodes = {}, name } = patch;
  if (!isObject(nodes) || (Object.keys(nodes).length === 0 && name === undefined)) {
    return Result.fail(new Refused("a patch names a step and its changed fields, or another name"));
  }
  const graph = structuredClone(run.launch.graph) as Json & { readonly nodes: readonly Json[] };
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
