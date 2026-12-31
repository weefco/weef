import type { JsonValue } from "./types.ts";
import { isJsonObject } from "../json.ts";
import { laneCeiling } from "./graph-walk.ts";
import { arr, isArr, isStr, obj } from "./wire.ts";
import type { Dict } from "./wire.ts";

// An explicit null counts as absent, so it cannot block a default.

export function bakeDefaults(graph: Dict): Dict {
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
    if (pre !== "" && !own.startsWith(pre)) n["context"] = pre + (own !== "" ? `\n\n${own}` : "");
    return n;
  });
  return { ...graph, nodes: nodes };
}
