// The `## Inputs` section every child prompt carries: parents inject, an `inputs:` ref picks a path,
// ancestor gate answers flow over data edges.
import { fansOf, idsOf, MISSING, refNodeId, resolveRef } from "./resolve.ts";
import { orderOnlyOf } from "./release.ts";
import { documentOrderJson, isJsonObject, pyRepr } from "../json.ts";
import type { Graph, JsonValue, Node, NodeId, Ref } from "../grammar/types.ts";
import type { NodeRecord } from "./state.ts";
import type { Outputs } from "./release.ts";

export const INPUTS_CAP = 12000;
export const AUTO_INPUTS_CAP = 8000;
const INPUTS_BUDGET_DEFAULT = 200_000;

export type Inputs = { readonly section: string; readonly error?: string };

type InputsEnv = {
  readonly graph: Graph;
  readonly records: ReadonlyMap<NodeId, NodeRecord>;
  readonly outputs: Outputs;
  /** What a truncation marker names for one node's record: absolute, since an agent's cwd is its own
   *  `work/<id>` and a run-relative name there is ambiguous. */
  readonly nodeRecordFile: (id: NodeId) => string;
};

/** The caps and the budget count CODE POINTS: an astral character costs one here and two UTF-16
 *  units under `string.length`. */
const codePointCount = (body: string): number => [...body].length;

export function capCodePoints(body: string, cap: number): { readonly kept: string; readonly dropped: number } {
  const points = [...body];
  return points.length > cap
    ? { kept: points.slice(0, cap).join(""), dropped: points.length - cap }
    : { kept: body, dropped: 0 };
}

export function truncationMarkers(dropped: number, target: string, noun: "record" | "records"): {
  readonly inline: string;
  readonly advice: string;
} {
  return {
    inline: `\n…[truncated ${String(dropped)} chars; full ${noun} at ${target}]`,
    advice: `[truncated: read ${target} for the full ${noun} before deciding coverage]`,
  };
}

export function inputsBlock(label: string, value: JsonValue, cap: number, recordFile?: string): string {
  const body = documentOrderJson(value, 2);
  const cut = capCodePoints(body, cap);
  if (cut.dropped > 0) {
    if (recordFile === undefined) {
      return `${label}\n\`\`\`json\n${cut.kept}\n…[truncated ${String(cut.dropped)} chars]\n\`\`\`\n`;
    }
    const markers = truncationMarkers(cut.dropped, recordFile, "record");
    return `${label}\n\`\`\`json\n${cut.kept}${markers.inline}\n\`\`\`\n${markers.advice}`;
  }
  return `${label}\n\`\`\`json\n${body}\n\`\`\``;
}

/** A ref whose HEAD committed `skipped` resolves to a labelled skip-sentinel block, not the `not
 *  resolvable` death. */
function skipSentinel(env: InputsEnv, ref: Ref): string | undefined {
  const head = refNodeId(ref, idsOf(env.graph.nodes));
  const record = env.records.get(head);
  if (record === undefined || record.status !== "skipped") return undefined;
  const output = record.output;
  const payload: JsonValue = isJsonObject(output) && Object.keys(output).length > 0
    ? output : { skipped: "skipped" };
  const marker = isJsonObject(payload) ? (payload["skipped"] ?? "skipped") : "skipped";
  return inputsBlock(
    `${ref} (skipped: ${typeof marker === "string" ? marker : "skipped"})`,
    payload,
    INPUTS_CAP,
    env.nodeRecordFile(head),
  );
}

/** The graph's nodes by id, kept beside the node list: every input built walks it. */
const nodesByGraph = new WeakMap<readonly Node[], ReadonlyMap<NodeId, Node>>();

function byIdOf(graph: Graph): ReadonlyMap<NodeId, Node> {
  const known = nodesByGraph.get(graph.nodes);
  if (known !== undefined) return known;
  const byId: ReadonlyMap<NodeId, Node> = new Map(graph.nodes.map((each) => [each.id, each]));
  nodesByGraph.set(graph.nodes, byId);
  return byId;
}

function dataAncestors(env: InputsEnv, node: Node): Node[] {
  const byId = byIdOf(env.graph);
  const seen = new Set<NodeId>();
  const ancestors: Node[] = [];
  const selfOrder = new Set(orderOnlyOf(node));
  const stack: NodeId[] = (node.after ?? []).filter((id) => !selfOrder.has(id));
  for (;;) {
    const id = stack.pop();
    if (id === undefined) break;
    if (seen.has(id)) continue;
    seen.add(id);
    const each = byId.get(id);
    if (each === undefined) continue;
    const skip = new Set(orderOnlyOf(each));
    stack.push(...(each.after ?? []).filter((dep) => !skip.has(dep)));
    ancestors.push(each);
  }
  return ancestors.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export function buildInputs(node: Node, env: InputsEnv): Inputs {
  const refs: readonly Ref[] = "inputs" in node ? node.inputs ?? [] : [];
  const blocks: string[] = [];
  const ids = idsOf(env.graph.nodes);
  const covered = new Set(refs.map((ref) => refNodeId(ref, ids)));
  const injected = new Set(covered);
  const orderOnly = new Set(orderOnlyOf(node));
  const fans = fansOf(env.graph.nodes);
  for (const parent of node.after ?? []) {
    const output = env.outputs.get(parent);
    if (output !== undefined && !covered.has(parent) && !orderOnly.has(parent)) {
      blocks.push(inputsBlock(parent, output, AUTO_INPUTS_CAP, env.nodeRecordFile(parent)));
    } else if (fans.has(parent) && !covered.has(parent) && !orderOnly.has(parent)) {
      // A fan-out whose failure `on_fail` caught is still a failed fan-out: its step behind is told so.
      const caught = env.records.get(parent)?.output;
      const block = isJsonObject(caught) && caught["skipped"] === "on_fail" ? skipSentinel(env, parent as Ref) : undefined;
      if (block !== undefined) blocks.push(block);
    }
    injected.add(parent);
  }
  for (const each of dataAncestors(env, node)) {
    const output = env.outputs.get(each.id);
    if (each.type !== "gate" || injected.has(each.id) || output === undefined) continue;
    if (!isJsonObject(output) || !Object.hasOwn(output, "answer")) continue;
    blocks.push(inputsBlock(`${each.id} (ancestor gate answer)`, output, AUTO_INPUTS_CAP, env.nodeRecordFile(each.id)));
    injected.add(each.id);
  }
  for (const ref of refs) {
    const value = resolveRef(env.outputs, ref, fans, ids);
    if (value === MISSING) {
      const sentinel = skipSentinel(env, ref);
      if (sentinel !== undefined) {
        blocks.push(sentinel);
        continue;
      }
      return { section: "", error: `inputs: ${ref} not resolvable` };
    }
    blocks.push(inputsBlock(ref, value, INPUTS_CAP, env.nodeRecordFile(refNodeId(ref, ids))));
  }
  const section = `## Inputs\n\n${blocks.join("\n\n")}`;
  const spent = codePointCount(section);
  if (spent > INPUTS_BUDGET_DEFAULT) {
    const biggest = blocks.reduce((best, block) => (codePointCount(block) > codePointCount(best) ? block : best), "");
    return {
      section: "",
      error: `inputs: assembled ${String(spent)} chars exceeds the ${String(INPUTS_BUDGET_DEFAULT)}-char `
        + `input budget (largest block ${pyRepr(biggest.split("\n")[0] ?? "")} at `
        + `${String(codePointCount(biggest))} chars); narrow the node's inputs`,
    };
  }
  return { section };
}
