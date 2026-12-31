import type { JsonValue } from "./types.ts";
import { isJsonObject, pyRepr } from "../json.ts";
import type { GraphError } from "./errors.ts";
import { RUN_KEY_OK, RUN_REF } from "./laws.ts";
import type { NodeId } from "./types.ts";
import { arr, isArr, isStr, nodeId, obj } from "./wire.ts";
import type { Dict } from "./wire.ts";

// The `{run.KEY}` contract family: one enumeration of the texts a contract may bind into.

/** What the launch door does with one operative text: `argv` is exec'd, so a reference left in it is refused. */
type OperativeRole = "render" | "argv" | "literal";

/** One place on the operative surface: `field` is what a refusal names it as; `path` is the same place in segments. */
type OperativeEntry = {
  readonly field: string;
  readonly path: readonly (string | number)[];
  readonly text: string;
  readonly role: OperativeRole;
};

/** The wire keys holding text a `{run.KEY}` may bind into, with what the door may do to each; each walk reports in this order. */
export function operativeEntries(
  node: Dict, typeOf: JsonValue | undefined = node["type"],
): readonly OperativeEntry[] {
  const out: OperativeEntry[] = [];
  const push = (path: readonly (string | number)[], text: string, role: OperativeRole): void => {
    const field = path.reduce<string>((soFar, seg) => typeof seg === "number"
      ? `${soFar}[${String(seg)}]` : soFar === "" ? seg : `${soFar}.${seg}`, "");
    out.push({ field, path, text, role });
  };
  const argv = (base: readonly string[], list: unknown): void => {
    arr(list).forEach((a, i) => { if (isStr(a)) push([...base, i], a, "argv"); });
  };
  for (const f of ["goal", "context", "question", "profile", "repo"]) {
    if (isStr(node[f])) push([f], node[f], "render");
  }
  if (typeOf === "echo" && isStr(node["output"])) push(["output"], node["output"], "literal");
  arr(node["options"]).forEach((o, i) => { if (isStr(o)) push(["options", i], o, "literal"); });
  const wait = obj(node["wait"]);
  if (wait !== undefined) argv(["wait", "until_argv"], wait["until_argv"]);
  const fo = obj(node["fanout"]);
  if (fo !== undefined) {
    if (isStr(fo["goal"])) push(["fanout", "goal"], fo["goal"], "render");
    arr(fo["items"]).forEach((it, i) => {
      if (isJsonObject(it) && isStr(it["goal"])) push(["fanout", "items", i, "goal"], it["goal"], "render");
    });
  }
  return out;
}

/** Render every renderable operative text in the enumeration's order, copy-on-write. `renderText` is handed the text
 *  and whether the place is fan-out territory: under `fanout`, or the node's own `goal` when it carries one, which
 *  the runner re-interpolates per item exactly like `fanout.goal`. A throw propagates out of a partial copy. */
export function renderOperative(
  node: Dict, renderText: (text: string, fanout: boolean) => string,
): Dict {
  const hasFanout = obj(node["fanout"]) !== undefined;
  let out: Dict = { ...node };
  for (const entry of operativeEntries(node)) {
    if (entry.role !== "render") continue;
    const fanout = entry.field.startsWith("fanout.") || (entry.field === "goal" && hasFanout);
    const written = writeAt(out, entry.path, renderText(entry.text, fanout));
    out = isJsonObject(written) ? written : out;
  }
  return out;
}

/** Write one text at one operative path, shallow-copying every list and mapping on the way so a render never mutates the document. */
function writeAt(holder: JsonValue | undefined, path: readonly (string | number)[], value: string): JsonValue {
  const [head, ...rest] = path;
  if (head === undefined || holder === undefined) return value;
  if (typeof head === "number") {
    const items = isArr(holder) ? holder : [];
    return items.map((item, i) => (i === head
      ? rest.length === 0 ? value : writeAt(items[head], rest, value)
      : item));
  }
  if (!isJsonObject(holder)) return holder;
  return { ...holder, [head]: rest.length === 0 ? value : writeAt(holder[head], rest, value) };
}

/** The {run.KEY} names operative text and the where/by seam use: a `{run.KEY}` is a reference exactly when it sits on
 *  the operative enumeration. Callers ask over two graphs: the grammar's contract rules over the SUBMITTED graph, where
 *  every `by` case can still be reached so a case is judged by what it could bind, and the door's totality pass over the
 *  MATERIALIZED graph, whose chosen patch has already landed and whose pruned cases are gone. */
export function referKeys(graph: Dict): Set<string> {
  const out = new Set<string>();
  const refsIn = (text: string): void => {
    for (const m of text.matchAll(RUN_REF)) out.add(m[1] ?? "");
  };
  const dfs = obj(graph["defaults"]);
  if (dfs !== undefined && isStr(dfs["context"])) refsIn(dfs["context"]);
  for (const node of arr(graph["nodes"])) {
    if (!isJsonObject(node)) continue;
    for (const entry of operativeEntries(node)) refsIn(entry.text);
    const where = obj(node["where"]);
    if (where !== undefined && isStr(where["param"])) out.add(where["param"]);
    for (const [slot, cases] of Object.entries(obj(node["by"]) ?? {})) {
      out.add(slot);
      for (const patch of Object.values(obj(cases) ?? {})) {
        // A patch is a partial node judged under the patched `type` when it rewrites it, the node's own otherwise.
        const p = obj(patch);
        if (p === undefined) continue;
        for (const entry of operativeEntries(p, p["type"] ?? node["type"])) refsIn(entry.text);
      }
    }
  }
  return out;
}

/** One row per distinct malformed literal, naming the place it sits. */
function scanRunRefs(text: string, node: NodeId | null, field: string): GraphError[] {
  const out: GraphError[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(RUN_REF)) {
    const literal = m[0] ?? "";
    if (RUN_KEY_OK.test(m[1] ?? "") || seen.has(literal)) continue;
    seen.add(literal);
    out.push({
      node,
      field: "run_ref",
      msg:
        `malformed run_context reference ${pyRepr(literal)} in ${field}: the key must be a single identifier ` +
        "([A-Za-z_][A-Za-z0-9_]*), so this literal can never bind and the launch would refuse at every " +
        "run_context — reword the prose, write the value literally, or bind a real key",
    });
  }
  return out;
}

export function runRefScan(graph: Dict, safeNodes: readonly (JsonValue | Dict)[]): GraphError[] {
  const errs: GraphError[] = [];
  for (const node of safeNodes) {
    if (!isJsonObject(node)) continue;
    const nid = isStr(node["id"]) ? nodeId(node["id"]) : null;
    for (const entry of operativeEntries(node)) errs.push(...scanRunRefs(entry.text, nid, "node render surface"));
  }
  const defaults = obj(graph["defaults"]);
  if (defaults !== undefined && isStr(defaults["context"])) {
    errs.push(...scanRunRefs(defaults["context"], nodeId("defaults"), "defaults.context"));
  }
  return errs;
}
