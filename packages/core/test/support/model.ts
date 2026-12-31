// No partial fold: the close is failed-if-any-failed-or-stuck else done; a machine gate releases by status, not time, so only a
// human hold stays held.
import type { JsonObject, JsonValue } from "../../src/grammar/types.ts";
export type Outcome = { readonly status: "done" | "partial" | "failed"; readonly output?: JsonValue };
export type World = {
  readonly outcomes: (id: string, seat: number) => Outcome; // solo agent: seat 0; fan item: its index
  readonly gateAnswers: Readonly<Record<string, string>>;
  readonly released: (id: string) => boolean; // produced none of its declared effects
};
type St = "pending" | "done" | "partial" | "failed" | "skipped" | "held";
export type Model = { readonly statuses: Record<string, St>; readonly outputs: Record<string, JsonValue>; readonly verdict: string; readonly abort: boolean };
const MISSING = Symbol("missing");
const oo = (n: JsonObject): string[] => ((n["order_only"] as string[] | undefined) ?? []).map(String);
/** `resolve_ref`: dotted paths through objects and integer list indexes. */
function resolve(v: JsonValue | typeof MISSING, parts: readonly string[]): JsonValue | typeof MISSING {
  let cur: JsonValue | typeof MISSING = v;
  for (const part of parts) {
    if (cur === MISSING) return MISSING;
    if (Array.isArray(cur)) { const at = Number(part); cur = Number.isInteger(at) && at >= 0 && at < cur.length ? cur[at] as JsonValue : MISSING; }
    else if (cur !== null && typeof cur === "object") cur = Object.hasOwn(cur, part) ? (cur as Record<string, JsonValue>)[part] as JsonValue : MISSING;
    else return MISSING;
  }
  return cur;
}
/** The when the generator emits: `out.<id>.<path> == '<lit>'`; an unresolvable path is false. */
function whenTrue(when: JsonValue | undefined, out: Record<string, JsonValue>): boolean {
  if (when === undefined) return true;
  const [, head = "", dotted = "", want = ""] = /^out\.([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]+)*) == '([^']*)'$/.exec(String(when)) ?? [];
  if (head === "") throw new Error(`planner-model: when outside the model: ${String(when)}`);
  return resolve(out[head] ?? MISSING, dotted === "" ? [] : dotted.slice(1).split(".")) === want;
}
/** The seconds a machine gate's timer waits before answering itself, or undefined when the node has no timer (no `wait`, or a check
 * park) this clockless fixpoint models. */
function timerWaitS(n: JsonObject): number | undefined {
  const w = n["wait"];
  if (w === null || typeof w !== "object" || Array.isArray(w)) return undefined;
  const fields = w as Record<string, JsonValue>;
  if (fields["until_argv"] !== undefined) return undefined;
  return typeof fields["wait_s"] === "number" ? fields["wait_s"] : undefined;
}
export function modelRun(doc: JsonObject, w: World): Model {
  const nodes = ((doc["nodes"] as JsonValue[] | undefined) ?? []) as JsonObject[];
  const byid: Record<string, JsonObject> = Object.fromEntries(nodes.map((n) => [String(n["id"]), n]));
  const st: Record<string, St> = Object.fromEntries(nodes.map((n) => [String(n["id"]), "pending"]));
  const out: Record<string, JsonValue> = {};
  let abort = false, held = false;
  const after = (n: JsonObject): string[] => ((n["after"] as JsonValue[] | undefined) ?? []).map(String);
  const settled = (id: string): boolean => ["done", "partial", "failed", "skipped"].includes(st[id] as St);
  const keyOf = (ref: string): readonly [string, string[]] => { const [head = "", ...rest] = ref.split("."); return [head, rest]; };
  // `dead_set`: failed, closed over plain edges onto pending consumers; rescue already renamed its producer to skipped.
  const deadSet = (): Set<string> => {
    const dead = new Set(nodes.filter((n) => st[String(n["id"])] === "failed").map((n) => String(n["id"])));
    for (let grew = true; grew;) {
      grew = false;
      for (const n of nodes) { const id = String(n["id"]);
        if (st[id] === "pending" && !dead.has(id) && after(n).some((a) => dead.has(a))) { dead.add(id); grew = true; } }
    }
    return dead;
  };
  // `order_ok`: an ordering edge waits for a finish (partial counts) or a dead predecessor, spliced outright.
  let dead = deadSet();
  const orderOk = (id: string): boolean => ["done", "skipped", "partial"].includes(st[id] as St) || dead.has(id);
  // `dep_satisfied`: a partial releases a plain edge only to a node with `after_partial` or a released producer; ordering edges
  // consume nothing.
  const rel = (a: string): boolean => st[a] === "partial" && w.released(a);
  const edgeOk = (n: JsonObject, a: string): boolean =>
    oo(n).includes(a) ? orderOk(a)
      : st[a] === "done" || st[a] === "skipped" || st[a] === "partial" && (n["after_partial"] === true || rel(a));
  const depsOk = (n: JsonObject): boolean => after(n).every((a) => edgeOk(n, a));
  /** The committed record's own output, whatever its status; `out` carries only what a `when`, an `inputs` ref or a join key
   * resolves, never a skipped row. */
  const rec: Record<string, JsonValue> = {};
  const commit = (id: string, status: St, output?: JsonValue): void => { // a partial IS an output
    st[id] = status;
    if (output !== undefined) rec[id] = output;
    if (status === "done" || status === "partial") out[id] = output as JsonValue;
  };
  // `_on_fail_handles`: `skip` always catches; any other must name an existing agent that is neither this node nor one of its
  // after-ancestors.
  const onFailHandles = (n: JsonObject, of: string): boolean => {
    if (of === "skip") return true;
    const fallback = byid[of];
    if (fallback === undefined || String(fallback["type"]) !== "agent" || of === String(n["id"])) return false;
    const ancestors = new Set<string>();
    const stack = after(n);
    while (stack.length > 0) {
      const anc = stack.pop() as string;
      if (ancestors.has(anc) || !Object.hasOwn(byid, anc)) continue;
      ancestors.add(anc);
      stack.push(...after(byid[anc] as JsonObject));
    }
    return !ancestors.has(of);
  };
  // `_on_fail_catch` runs at the quiescent boundary, after the wave's commits: `skip` or a valid else-arm rewrites the death to
  // `skipped`, `abort` (read first) flags the run and leaves `failed`.
  const flagged = new Set<string>(); // an abort already flagged is not progress twice
  const onFailCatch = (): boolean => {
    let caught = false;
    for (const n of nodes) {
      const id = String(n["id"]);
      if (st[id] !== "failed" || String(n["type"]) !== "agent") continue; // a join gets no catch
      const of = n["on_fail"];
      if (typeof of !== "string") continue;
      if (of === "abort") {
        if (!flagged.has(id)) { flagged.add(id); armFlag(id); caught = true; }
        continue;
      }
      if (!onFailHandles(n, of)) continue;
      const died = (rec[id] ?? {}) as JsonValue & { error?: string; error_class?: string };
      commit(id, "skipped", {
        skipped: "on_fail", caught_error: died.error ?? null, caught_error_class: died.error_class ?? null,
      });
      caught = true;
    }
    return caught;
  };
  const depsSettled = (n: JsonObject): boolean => after(n).every((a) => settled(a) || (oo(n).includes(a) && orderOk(a)));
  const requiresMet = (n: JsonObject): boolean => !Object.entries((n["requires"] as Record<string, JsonValue> | undefined) ?? {})
    .some(([anc, paths]) => (st[anc] === "partial" && n["after_partial"] !== true && !rel(anc))
      || (paths as JsonValue[]).some((p) => { const [head, rest] = keyOf(String(p)); const v = resolve(out[head] ?? MISSING, rest); return v === MISSING || v === null; }));
  // A ready gate with no answer and a `wait` does not hold: its timer park answers itself at the deadline and commits done; only a
  // gate with no clock (or an `until_argv` check gate) holds.
  const gateNode = (n: JsonObject): boolean => {
    const id = String(n["id"]);
    if (!whenTrue(n["when"], out)) { const p = String(n["on_skip"] ?? "prune") === "pass"; commit(id, p ? "done" : "skipped", p ? { gate: "skipped" } : undefined); }
    else if (w.gateAnswers[id] !== undefined) commit(id, "done", w.gateAnswers[id]); // a human pre-empts the park
    else {
      const waitS = timerWaitS(n);
      if (waitS !== undefined) commit(id, "done", { answer: "timer", waited_s: waitS, _machine: true });
      else { st[id] = "held"; held = true; }
    }
    return true;
  };
  const agentNode = (n: JsonObject): boolean => {
    const id = String(n["id"]);
    if (!whenTrue(n["when"], out)) { const p = String(n["on_skip"] ?? "prune") === "pass"; commit(id, p ? "done" : "skipped", p ? { agent: "skipped" } : undefined); return true; }
    if (((n["inputs"] as JsonValue[] | undefined) ?? []).some((ref) => { // an unresolvable input dies at spawn
      const [head, rest] = keyOf(String(ref));
      return (st[head] === "done" || st[head] === "partial") && resolve(out[head] ?? MISSING, rest) === MISSING; })) { commit(id, "failed"); return true; } // a spawn-blocked death: raw
    const fo = n["fanout"] as JsonObject | undefined;
    if (fo === undefined) {
      // Every agent death is committed raw here; `_on_fail_catch` at the wave boundary owns the `on_fail` arm.
      const oc = w.outcomes(id, 0);
      commit(id, oc.status, oc.output);
      return true;
    }
    const [fromHead, fromRest] = keyOf(String(fo["items_from"] ?? ""));
    const items = (fo["items"] as JsonValue[] | undefined) ?? (fromHead === "" ? MISSING : resolve(out[fromHead] ?? MISSING, fromRest));
    if (!Array.isArray(items) || items.length === 0) { commit(id, "failed", { items: [] }); // dead branch is loud
      // fanoutEmptyAborts (src/engine/fanout.ts): the flag rides unless a fallback-id arm (`skip` included) owns the death.
      if (typeof n["on_fail"] !== "string" || ["skip", "abort"].includes(String(n["on_fail"]))) armFlag(id); return true; }
    const rows = items.map((item, at) => { const oc = w.outcomes(id, at); // no cancelled rows in this world
      return { item, status: oc.status, ...(oc.output === undefined ? {} : { output: oc.output }) }; });
    const merged = rows.filter((r) => r.status !== "failed").map((r) => r.output as JsonValue);
    const declared = Number(fo["quorum"]); // an undeclared quorum is a majority, not all
    const quorum = Math.min(Number.isFinite(declared) && declared > 0 ? declared : Math.floor(items.length / 2) + 1, items.length);
    commit(id, merged.length >= quorum ? "done" : "failed", { items: merged, all_results: rows });
    return true;
  };
  // The tail the flag carries: the agent lanes of the wave the flag was born in — the flag empties the next wave's ready set, never
  // this one's.
  const tail = new Set<string>();
  const edges = new Map(nodes.map((n) => [String(n["id"]), [
    ...after(n), ...Object.keys((n["requires"] as Record<string, JsonValue> | undefined) ?? {})]]));
  const depths = new Map<string, number>();
  const depthOf = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    let depth = 0;
    for (const parent of edges.get(id) ?? []) depth = Math.max(depth, depthOf(parent) + 1);
    depths.set(id, depth);
    return depth;
  };
  const armFlag = (deadId: string): void => {
    if (!abort) {
      const wave = depthOf(deadId);
      for (const n of nodes) {
        const id = String(n["id"]), kind = String(n["type"]);
        if (st[id] === "pending" && kind === "agent" && depthOf(id) <= wave && depsOk(n) && requiresMet(n)) tail.add(id);
      }
    }
    abort = true;
  };
  const block = (n: JsonObject): boolean => {
    const id = String(n["id"]), kind = String(n["type"]);
    if (kind === "echo") { if (!depsOk(n) || !depsSettled(n)) return false; commit(id, "done", n["output"] as JsonValue); return true; }
    // Beside the echo at the pass head, so no abort flag holds it back, and an exit is all its verdict.
    if (kind === "exec") { if (!depsOk(n) || !depsSettled(n)) return false; const oc = w.outcomes(id, 0); commit(id, oc.status === "done" ? "done" : "failed", oc.output); return true; }
    if (kind === "join") { // no deps_ok gate — the block reads its legs directly
      const legs = after(n), wait = String(n["wait"] ?? "terminal");
      if (wait === "terminal" ? !legs.every(settled) : !legs.some((a) => ["done", "partial"].includes(st[a] as St))) return false;
      const caught = (a: string): boolean => { const leg = byid[a], of = leg?.["on_fail"]; return leg?.["type"] === "agent" && typeof of === "string" && of !== "abort" && onFailHandles(leg, of); };
      if (wait === "terminal" && !abort && legs.some((a) => st[a] === "failed" && caught(a))) return false;
      if (wait === "terminal" && legs.some((a) => st[a] === "failed")) { commit(id, "failed"); return true; }
      const built: Record<string, JsonValue> = {}; let typo = false;
      const entries = Object.entries((n["keys"] as Record<string, JsonValue> | undefined) ?? {})
        .map(([label, ref]) => [label, String(ref)] as const).sort(([a], [b]) => (a < b ? -1 : 1));
      for (const [label, ref] of entries) { // a committed head without the path is an author typo
        const [head, rest] = keyOf(ref); const v = resolve(out[head] ?? MISSING, rest);
        if (v === MISSING) { if (st[head] === "done" || st[head] === "partial") { typo = true; break; } continue; }
        built[label] = v;
      }
      commit(id, typo ? "failed" : "done", typo ? undefined : built); return true;
    }
    if (kind === "gate" || kind === "agent") { // the ladder below the rungs
        // An aborted run refuses what spawns: later agents strand, while gates, boundary commits, echo, join and consolidate
        // partner still settle; the death's own wave is `tail`.
      if (kind === "agent" && abort && !tail.has(id)) return false;
      if (!depsOk(n) || !requiresMet(n)) return false;
      return kind === "gate" ? gateNode(n) : agentNode(n);
    }
    return false;
  };
  // The boundary pass: cascade, typed partial verdicts, then one decision per pass, every commit handing the next pass to the
  // cascade first.
  for (let progress = true; progress;) {
    progress = false;
    dead = deadSet();
    for (const n of nodes) { // prune cascade; a fallback survives its
      const id = String(n["id"]); // skipped on_fail-naming dep
      if (st[id] !== "pending" || after(n).length === 0 || !after(n).every((a) => st[a] === "skipped")) continue;
      if (after(n).some((a) => byid[a]?.["on_fail"] === id)) continue;
      commit(id, "skipped", { skipped: "all deps pruned" }); progress = true;
    }
    if (progress) continue;
    for (const n of nodes) { // the typed partial verdict: a pending plain edge onto
      const id = String(n["id"]); // an unreleased partial dies before it runs
      if (st[id] !== "pending" || !after(n).some((a) => st[a] === "partial" && !oo(n).includes(a) && n["after_partial"] !== true && !rel(a))) continue;
      commit(id, "failed"); progress = true;
    }
    if (progress) continue;
    for (const kind of ["echo", "exec", "join", "gate", "agent"]) {
      if (progress) break;
      for (const n of nodes) if (st[String(n["id"])] === "pending" && String(n["type"]) === kind && block(n)) { progress = true; break; }
    }
    if (!progress && onFailCatch()) progress = true; // one catch chance before blocking
  }
  const values = Object.values(st);
  // `dead_end_forks`: a done/partial router with >=2 after-consumers whose every edge is untaken fails the close; a `{skipped:
  // "on_fail"}` consumer took its edge.
  const consumers: Record<string, string[]> = {};
  for (const n of nodes) for (const a of after(n)) (consumers[a] ??= []).push(String(n["id"]));
  const deadEndForks = (): string[] => {
    const edgeUntaken = (c: string): boolean => st[c] === "skipped"
      && !(((rec[c] ?? {}) as JsonValue & { skipped?: string }).skipped === "on_fail");
    return nodes.map((n) => String(n["id"]))
      .filter((id) => (st[id] === "done" || st[id] === "partial")
        && (consumers[id] ?? []).length >= 2
        && (consumers[id] ?? []).every(edgeUntaken));
  };
  // `skip_ledger`: a node whose own false `when` skipped it owes `skip_ok: true` or a done `alternate_validation` once any node
  // behind it commits done; otherwise the close is failed.
  const skipOwed = (): string[] => {
    const owed: string[] = [];
    for (const n of nodes) {
      const id = String(n["id"]);
      if (n["when"] === undefined || st[id] !== "skipped") continue;
      const marker = ((rec[id] ?? {}) as JsonValue & { skipped?: string }).skipped;
      if (marker === "all deps pruned" || marker === "on_fail") continue;
      const seen = new Set<string>([id]);
      const stack = [id];
      let green = false;
      while (stack.length > 0 && !green) {
        for (const c of consumers[stack.pop() as string] ?? []) {
          if (seen.has(c)) continue;
          seen.add(c);
          stack.push(c);
          if (st[c] === "done") { green = true; break; }
        }
      }
      if (!green) continue; // the arm's whole subtree died: the prune default, no debt
      const alt = n["alternate_validation"];
      if (n["skip_ok"] === true || (typeof alt === "string" && st[alt] === "done")) continue;
      owed.push(id);
    }
    return owed;
  };
  const verdict = held ? "held" // a park is not a verdict; no partial folds it
    : abort || values.includes("failed") || values.includes("pending") ? "failed"
      : deadEndForks().length > 0 || skipOwed().length > 0 ? "failed" // WF-GRAFT-4: a dead fork fails the close; so does an unpaid skip
        : "done";
  return { statuses: st, outputs: out, verdict, abort };
}
