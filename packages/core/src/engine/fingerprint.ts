// Fingerprints are a byte contract, pinned by the oracle in `parity/oracle/efp.json`.
import { LANE_WIDTH_KEYS } from "../grammar/laws.ts";
import { sha256Hex } from "../grammar/wire.ts";
import { compareCodePoints, isJsonObject, sortedPythonJson } from "../json.ts";
import type { JsonObject, JsonValue, NodeId } from "../grammar/types.ts";
import { DEF_WIRE_KEY, wireName, type RecordStamp, type Settled } from "./state.ts";

/** The rule leaves out what is not work. */
export const FP_RULE_VERSION = 2;

export function stampOf(efpValue: string): RecordStamp {
  return { efp: efpValue, fpRuleVersion: FP_RULE_VERSION };
}

/** The nodes of one graph as they were submitted, and the stamp each one's record carries. */
type WireStamps = {
  readonly stored: (id: NodeId) => JsonObject;
  readonly efpOf: (id: NodeId) => string;
  readonly stamp: (id: NodeId) => RecordStamp;
};

/** Each of the three throws for an id the graph does not hold, which is a fault. */
export function wireStamps(wire: WireNodes): WireStamps {
  const memo = new Map<string, string>();
  const stored = (id: NodeId): JsonObject => {
    const node = wire.get(id);
    if (node === undefined) throw new Error(`'${id}' has no stored node object`);
    return node;
  };
  const efpOf = (id: NodeId): string => efp(wire, stored(id), memo);
  return { stored, efpOf, stamp: (id) => stampOf(efpOf(id)) };
}

/** The def stamp as a gate's answer file carries it, inside its answer: the only writer of that
 *  pair, and the trace never shows either name. */
export function defStamp(efpValue: string): JsonObject {
  return { [DEF_WIRE_KEY]: efpValue, [wireName("fpRuleVersion")]: FP_RULE_VERSION };
}
/** A verdict with no answer object to stamp is returned untouched, which keeps a bare gate death
 *  byte-identical to the shape the trace prints. */
export function withDefStamp(disposed: Settled, efpValue: string): Settled {
  return isJsonObject(disposed.output)
    ? { ...disposed, output: { ...disposed.output, ...defStamp(efpValue) } }
    : disposed;
}

/** Budgets are not work, so the work identity leaves them out (`shape` included: naming a shape
 *  re-runs nothing). Not the door's admitted `BUDGET_KEYS`: this is what the hash drops. */
const WORK_IDENTITY_EXCLUDED_KEYS = new Set(["max_turns", "timeout", "run_budget", "shape", "budget"]);
/** How wide a node runs is not what the node is. These ARE the lane axes' names, so a renamed axis
 *  moves the hash with the law instead of re-defing every node. */
const CONCURRENCY_KEYS = new Set<string>(LANE_WIDTH_KEYS);
/** Route policy is host state, not the author's work. */
const POLICY_KEYS = new Set(["require_route", "route_verified", "substrate_substituted", "resume_hint"]);
/** The separator fingerprint parts are joined with: U+241F, a byte no author's text can reach. */
const EFP_SEP = "␟";

export function defHash(node: Readonly<Record<string, JsonValue>>): string {
  const kept: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(node)) {
    if (WORK_IDENTITY_EXCLUDED_KEYS.has(key) || CONCURRENCY_KEYS.has(key) || POLICY_KEYS.has(key)) continue;
    kept[key] = value;
  }
  return sha256_16(sortedPythonJson(kept));
}

export type WireNodes = ReadonlyMap<NodeId, Readonly<Record<string, JsonValue>>>;

/** Own def plus every `after` ancestor's effective fingerprint, sorted by id. A cycle cuts to "?"
 *  and is never memoized: an entry derived from a cut walk is not a pure function of the node. */
export function efp(byid: WireNodes, node: Readonly<Record<string, JsonValue>>, memo: Map<string, string> = new Map()): string {
  return efpWalk(byid, node, new Set<string>(), memo)[0];
}

function efpWalk(byid: WireNodes, node: Readonly<Record<string, JsonValue>>, seen: ReadonlySet<string>,
                 memo: Map<string, string>): [string, boolean] {
  const id = typeof node["id"] === "string" ? node["id"] : "";
  if (seen.has(id)) return ["?", true];
  const hit = memo.get(id);
  if (hit !== undefined) return [hit, false];
  const next = new Set(seen).add(id);
  const parts = [defHash(node)];
  const after: readonly JsonValue[] = Array.isArray(node["after"]) ? node["after"] : [];
  let tainted = false;
  for (const dep of [...after].filter((d): d is string => typeof d === "string").sort(compareCodePoints)) {
    const parent = byid.get(dep as NodeId);
    if (parent === undefined) continue;
    const [value, t] = efpWalk(byid, parent, next, memo);
    parts.push(value);
    tainted = tainted || t;
  }
  const value = sha256_16(parts.join(EFP_SEP));
  if (!tainted) memo.set(id, value);
  return [value, tainted];
}

function sha256_16(text: string): string {
  return sha256Hex(text).slice(0, 16);
}
