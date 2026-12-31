import { arr, isArr, isStr, obj, keysNotIn, sha256Hex } from "./wire.ts";
import type { Dict } from "./wire.ts";
import { escapesRunDir } from "./laws.ts";
import { ambiguousRefMsg, readRef } from "./refs.ts";
import type { JsonObject, JsonValue } from "./types.ts";
import { LEDGER_ARTIFACT_KEYS } from "./types.ts";
import { isJsonObject, pyList, pyRepr, pyStr } from "../json.ts";
import type { GraphError } from "./errors.ts";
import { ancestryIndexOf } from "./graph-walk.ts";

// ANY CASE: the declared text is lowered before the comparison; the opposite law (lowercase only) is in `rules-node.ts`.
const ARTIFACT_SHA_HEX64_CASE_INSENSITIVE = /^[0-9a-fA-F]{64}$/;

function ledgerItemLabel(item: Dict): string {
  for (const k of ["key", "id", "name", "file", "source"]) {
    const v = item[k];
    if (isStr(v) && v.trim() !== "") return pyRepr(v);
  }
  return pyStr(item).slice(0, 80);
}

/** What a run dir can answer about one declared artifact path: its bytes, or nothing. */
type LedgerRead = (path: string) => Buffer | undefined;

/** The structural half charged with no run dir, plus, given `read`, a re-measure of the declared bytes. */
function ledgerErrors(graph: Dict, read: LedgerRead | undefined): GraphError[] {
  const errs: GraphError[] = [];
  const E = (node: JsonValue | null, msg: string): void => { errs.push({ node, field: "fanout.ledger", msg }); };
  const nodes = arr(graph["nodes"]).filter(isJsonObject);
  const ancestry = ancestryIndexOf(nodes);
  const ids = new Set<string>();
  for (const node of nodes) if (isStr(node["id"])) ids.add(node["id"]);
  for (const n of nodes) {
    const nid = n["id"] ?? null;
    const fo = obj(n["fanout"]);
    if (fo === undefined) continue;
    const led = fo["ledger"];
    if (!isArr(led)) continue;
    const items = isArr(fo["items"]) ? fo["items"] : null;
    if (items !== null) {
      for (let i = led.length - 1; i > items.length - 1; i -= 1) E(nid, `ledger row ${i} has no item — rows must map 1:1 to fanout.items (${items.length} items, ${led.length} rows)`);
      items.forEach((item, i) => { if (isJsonObject(item) && i >= led.length) E(nid, `item ${i} ${ledgerItemLabel(item)} is missing ledger source (fanout.ledger row ${i} is absent — every item's declared input must have exactly one ledger row)`); });
    }
    const seen = new Map<string, number>();
    led.forEach((row, i) => {
      let src: JsonValue | undefined;
      let art: JsonValue | undefined;
      if (isStr(row)) src = row;
      else if (isJsonObject(row)) { src = row["source"]; art = row["artifact"]; }
      else { E(nid, `ledger row ${i} ${pyStr(row).slice(0, 80)} must be a '<node_id>.<dotted.path>' string or an object {"source": ..., "artifact": {"file": ..., "sha256"?}}`); return; }
      if (!isStr(src) || src.trim() === "" || src.trim() !== src || !src.includes(".") || (src.split(".", 2)[1] ?? "") === "") {
        E(nid, `ledger row ${i} has an empty or malformed source ${pyRepr(src ?? null)}: a source is '<node_id>.<dotted.path>'`);
        return;
      }
      const reading = readRef(src, ids);
      if (reading.kind === "ambiguous") { E(nid, `ledger row ${i} source ${ambiguousRefMsg(src, reading.head, reading.also)}`); return; }
      const head = reading.head;
      if (!ancestry.requiresUpstreamOf(n, head)) { E(nid, `ledger row ${i} source ${pyRepr(src)} head ${pyRepr(head)} is not an ancestor of node ${pyRepr(nid)} (not in its \`after\` ancestry — only committed upstream outputs may feed the fan-out)`); return; }
      const prior = seen.get(src);
      if (prior !== undefined) { E(nid, `item ${i} is missing ledger source: ${pyRepr(src)} is already declared by ledger row ${prior} — sources must map 1:1, an item may not consume another item's source`); return; }
      seen.set(src, i);
      if (art === undefined || art === null) return;
      if (!isJsonObject(art) || Object.keys(art).length === 0) { E(nid, `ledger row ${i} artifact must be an object {"file": rel/path, "sha256"?}, got ${pyStr(art).slice(0, 80)}`); return; }
      for (const bad of keysNotIn(art, LEDGER_ARTIFACT_KEYS)) E(nid, `ledger row ${i} artifact has unknown key(s) ${pyList([bad])}; allowed: [${LEDGER_ARTIFACT_KEYS.join(", ")}]`);
      const f = art["file"];
      // The door refuses an empty or absolute path and nothing more: the climb out is left to the boot below.
      if (!isStr(f) || f.trim() === "" || f.startsWith("/")) { E(nid, `ledger row ${i} artifact.file ${pyRepr(f ?? null)} must be a non-empty relative path under the run dir`); return; }
      let sha = art["sha256"];
      if (sha !== undefined && sha !== null && !(isStr(sha) && ARTIFACT_SHA_HEX64_CASE_INSENSITIVE.test(sha))) { E(nid, `ledger row ${i} artifact.sha256 ${pyRepr(sha ?? null)} must be a 64-char hex digest`); sha = undefined; }
      if (read === undefined) return;
      if (escapesRunDir(f)) { E(nid, `ledger row ${i} artifact.file ${pyRepr(f)} escapes the run dir`); return; }
      const bytes = read(f);
      if (bytes === undefined) { E(nid, `item ${i} is missing source artifact '${f}': the declared input file does not exist in the run dir`); return; }
      if (typeof sha !== "string") return;
      const digest = sha256Hex(bytes);
      if (digest !== sha.toLowerCase()) E(nid, `ledger row ${i} artifact '${f}' sha256 mismatch: on disk ${digest}, declared ${sha} — the declared bytes and the run-dir bytes are not the same artifact`);
    });
  }
  return errs;
}

export function ledgerStructuralErrors(graph: Dict): GraphError[] {
  return ledgerErrors(graph, undefined);
}

/** The runner boot's re-measure: the door's law against the live run dir plus the climb out of it; refusing means ZERO children. */
export function bootLedgerErrors(graph: JsonObject, read: LedgerRead): GraphError[] {
  return ledgerErrors(graph, read);
}
