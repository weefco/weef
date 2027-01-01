import type { JsonValue } from "./types.ts";
import { isJsonObject } from "../json.ts";
import { laneCeiling } from "./graph-walk.ts";
import { withValues } from "./runrefs.ts";
import { arr, isArr, isStr, obj } from "./wire.ts";
import type { Dict } from "./wire.ts";

// An explicit null counts as absent, so it cannot block a default.

/** Whether a text begins with another one and goes on behind it with a space or a new line, or not at all, after punctuation if there is
 *  any. A doubt counts as no: with `Ask {run.WHO}` and Ann, a step that begins with `Ask Ann-Marie` would lose the shared context, and
 *  nobody would be told. The other mistake says a sentence twice. */
const beginsWith = (text: string, start: string): boolean =>
  text.startsWith(start) && (/\s$/u.test(start) || /^\p{P}*(?:\s|$)/u.test(text.slice(start.length)));

/** A context that begins with the shared one does not get it again. The two are compared as they come out with the `values` of the
 *  launch, and where the shared one has none of them in it, also as they are written, when any beginning counts. */
export function bakeDefaults(graph: Dict, values: Readonly<Record<string, string>> = {}): Dict {
  const said = (context: string): string => String(withValues({ context }, values)["context"]);
  const defaults = obj(graph["defaults"]) ?? {};
  const nodes = arr(graph["nodes"]).map((raw) => {
    if (!isJsonObject(raw)) return raw;
    const n: Record<string, JsonValue> = { ...raw };
    const partial = defaults["after_partial"];
    if (partial !== undefined && (n["after_partial"] === undefined || n["after_partial"] === null) && (n["type"] === undefined || n["type"] === "agent" || n["type"] === "gate" || n["type"] === "join")) {
      n["after_partial"] = partial;
    }
    if (n["type"] !== undefined && n["type"] !== "agent") return n;
    for (const k of ["max_turns", "timeout"] as const) {
      const ceiling = laneCeiling(n, defaults, k).ceiling;
      if ((n[k] === undefined || n[k] === null) && ceiling !== undefined) n[k] = ceiling;
    }
    for (const k of ["schema", "reasoning", "provider", "model"] as const) {
      const dv = defaults[k];
      if ((n[k] === undefined || n[k] === null) && dv !== undefined && dv !== null) n[k] = dv;
    }
    const fbm = defaults["fallback_models"];
    if ((n["fallback_models"] === undefined || n["fallback_models"] === null) && isArr(fbm)) n["fallback_models"] = [...fbm];
    const rt = defaults["retry"];
    if ((n["retry"] === undefined || n["retry"] === null) && isJsonObject(rt)) n["retry"] = { ...rt };
    if ((n["require_route"] === undefined || n["require_route"] === null) && "require_route" in defaults) {
      n["require_route"] = defaults["require_route"];
    }
    const pre = isStr(defaults["context"]) ? defaults["context"] : "";
    const own = isStr(n["context"]) ? n["context"] : "";
    const shared = said(pre);
    const has = beginsWith(said(own), shared) || (shared === pre && own.startsWith(pre));
    if (pre !== "" && !has) n["context"] = pre + (own !== "" ? `\n\n${own}` : "");
    return n;
  });
  return { ...graph, nodes: nodes };
}
