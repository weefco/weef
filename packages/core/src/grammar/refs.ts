import { pyRepr } from "../json.ts";

type RefReading =
  | { readonly kind: "ok"; readonly head: string; readonly path: readonly string[] }
  | { readonly kind: "ambiguous"; readonly head: string; readonly also: string; readonly path: readonly string[] };

export function readRef(ref: string, ids: ReadonlySet<string>): RefReading {
  const fits: string[] = [];
  for (let at = ref.indexOf("."); at > 0; at = ref.indexOf(".", at + 1)) {
    const prefix = ref.slice(0, at);
    if (ids.has(prefix)) fits.push(prefix);
  }
  if (ids.has(ref)) fits.push(ref);
  const first = ref.indexOf(".");
  const rest = (head: string): readonly string[] => (ref.length === head.length ? [] : ref.slice(head.length + 1).split("."));
  const head = fits[fits.length - 1];
  if (head === undefined) {
    return first < 0 ? { kind: "ok", head: ref, path: [] } : { kind: "ok", head: ref.slice(0, first), path: ref.slice(first + 1).split(".") };
  }
  const also = fits[fits.length - 2];
  return also === undefined
    ? { kind: "ok", head, path: rest(head) }
    : { kind: "ambiguous", head, also, path: rest(head) };
}

export function ambiguousRefMsg(ref: string, head: string, also: string): string {
  return `${pyRepr(ref)} fits two nodes, ${pyRepr(head)} and ${pyRepr(also)}: a dot in a node id reads as the dot before a field — rename one of the two`;
}
