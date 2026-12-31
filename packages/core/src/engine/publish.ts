// The publisher capability gate: a node that declares publication side effects closes only on a
// suite proof from an after-ancestor; the refusal's prose is a parity byte.
import type { Node, NodeId } from "../grammar/types.ts";
import type { ReadStatus } from "./state.ts";

const declaresPublication = (node: Node): boolean =>
  "publishes" in node && node.publishes === true;

/** A recognized proof producer: the door admits `suite_proof` on an agent or a gate only, so the
 *  key's presence already excludes an echo and a join. */
const isProducer = (node: Node): boolean =>
  "suite_proof" in node && node.suite_proof === true;

function proofProducers(node: Node, byId: ReadonlyMap<NodeId, Node>): NodeId[] {
  if (!declaresPublication(node)) return [];
  const producers: NodeId[] = [];
  const seen = new Set<NodeId>();
  const stack = [...(node.after ?? [])];
  for (;;) {
    const id = stack.pop();
    if (id === undefined) break;
    const ancestor = byId.get(id);
    if (ancestor === undefined || seen.has(id)) continue;
    seen.add(id);
    stack.push(...(ancestor.after ?? []));
    if (isProducer(ancestor)) producers.push(id);
  }
  return producers;
}

/** The mint law: a token is earned by declaring `suite_proof: true` and committing done. */
export function proofHolds(node: Node | undefined, state: ReadStatus | undefined): boolean {
  return node !== undefined && isProducer(node) && state === "done";
}

export function publisherRefusal(
  node: Node,
  byId: ReadonlyMap<NodeId, Node>,
  proven: (producer: NodeId) => boolean,
): { readonly missing: readonly NodeId[]; readonly why: string } | undefined {
  if (!declaresPublication(node)) return undefined;
  const producers = proofProducers(node, byId);
  if (producers.length === 0) {
    return { missing: [], why: PUBLISHER_REFUSAL(node, "no suite_proof node in this node's after-ancestry") };
  }
  const missing = producers.filter((producer) => !proven(producer));
  if (missing.length === 0) return undefined;
  return { missing, why: PUBLISHER_REFUSAL(node, missing.join(", ")) };
}

function PUBLISHER_REFUSAL(node: Node, missing: string): string {
  return `publisher_ungated: ${node.id as string} declares publication side effects and requires a verified `
    + "suite proof token; missing proof from: "
    + `${missing} (a node earns the token only by declaring suite_proof: true and committing done)`;
}
