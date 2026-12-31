import type { JsonValue } from "./types.ts";
import { isJsonObject, pyList, pyRepr } from "../json.ts";
import type { GraphError } from "./errors.ts";
import type { OwnerCaps, ValidateEnv } from "./env.ts";
import { BUDGET_KEYS, SCHEMA_KEYWORDS, WAKE_TIERS, isWakeTier } from "./types.ts";
import { isArr, isBool, isNum, isPyInt, isStr, jsonList, keysNotIn, strOrEmpty, wrongKey } from "./wire.ts";
import type { Dict } from "./wire.ts";

export function noFanout(n: Dict): boolean {
  return n["fanout"] === undefined || n["fanout"] === null;
}

export const ID_OK = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// A node id `<node>.<digits>` names an item of an existing node, so rules-node.ts refuses it; digits need no canonical form.
export const ID_ITEM_ALIAS = /^(.*)\.(\d+)$/;
export const BC_ITEM_TOKEN = /\{[A-Za-z0-9_]+\}/;
// The LEXICAL half of the run-dir path law; the on-disk half is `localFiles` in `local-files.ts`.
export function runDirRelative(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");
}
// The CONTAINMENT half of the run-dir path law: a `..` walk that leaves the run dir, or collapses onto it, escapes; only the boot asks it.
export function escapesRunDir(path: string): boolean {
  const walked: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (walked.length === 0) return true;
      walked.pop();
      continue;
    }
    walked.push(seg);
  }
  return walked.length === 0;
}
export const RUN_REF = /\{run\.([^{}]*)\}/g;
export const RUN_KEY_OK = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SCOPE_NODE = "node";
export const BUDGET_KEY = "budget";

// `matchAll`, not `.exec`: RUN_REF is global and `lastIndex` would carry over.
export function firstRunKey(text: string): string | null {
  const first = text.matchAll(RUN_REF).next();
  return first.done ? null : (first.value[1] ?? "");
}

export const CONCURRENCY_CAP = 4096;
// The wave size from which a fan-out with no authored waiting policy races instead of waiting.
export const FANOUT_RACE_MIN_ITEMS = 3;

/** The wave's race bar: how many items must end `done` before it starts nothing more, or `undefined` when it waits for every item. */
export function fanoutRaceBar(fo: Partial<Record<"quorum" | "quorum_mode", unknown>>, nWave: number): number | undefined {
  const authored = fo.quorum;
  if (isPyInt(authored) && authored > 0) return authored;
  if (fo.quorum_mode === "all" || nWave < FANOUT_RACE_MIN_ITEMS) return undefined;
  return fanoutMajority(nWave);
}

/** More than half the wave, rounded up; also the credit an aggregate needs before it commits `done`. */
export function fanoutMajority(nWave: number): number {
  return Math.floor(nWave / 2) + 1;
}
// The lane-width axes in their graph-key spelling; the camel-cased owner caps stay at the boundary (`OwnerCaps`).
export const LANE_WIDTH_KEYS = ["concurrency", "item_concurrency"] as const;
export type LaneWidthKey = (typeof LANE_WIDTH_KEYS)[number];
export type LaneWidths = Readonly<Record<LaneWidthKey, number>>;

/** What a graph gets that declares nothing, where the owner allows as much. */
const DEFAULT_WIDTHS: LaneWidths = { concurrency: 4, item_concurrency: 8 };

// An item is an agent of the run too, so a run that asks for more agents has the room for them in one fan-out without a second key.
export function laneWidths(declared: Partial<Record<LaneWidthKey, JsonValue | undefined>>, caps: OwnerCaps): LaneWidths {
  const concurrency = Math.min(isNum(declared["concurrency"]) ? declared["concurrency"] : DEFAULT_WIDTHS.concurrency, caps.maxConcurrency);
  const lanes = isNum(declared["item_concurrency"]) ? declared["item_concurrency"] : Math.max(DEFAULT_WIDTHS.item_concurrency, concurrency);
  return { concurrency, item_concurrency: Math.min(lanes, caps.maxItemConcurrency) };
}
const SEAT_CAP_FLOOR = 4;
const SEAT_CAP_CEILING = 64;
export function versionTuple(v: JsonValue | undefined): number[] | null {
  if (!isStr(v) || v.trim() === "") return null;
  const parts = v.trim().split(".");
  return parts.every((p) => /^\d+$/.test(p)) ? parts.map(Number) : null;
}

/** A seat cap: a bool or a float is never the integer, 0 is the off sentinel, the band is [4,64]. */
export function seatCapError(v: JsonValue, label: string): string | null {
  let n: number | null = null;
  if (isNum(v)) n = Number.isInteger(v) ? v : null;
  else if (isStr(v)) n = /^\s*-?\d+\s*$/u.test(v) ? Number(v.trim()) : null;
  if (n === null) return `${label}=${pyRepr(v)} is not an integer`;
  if (n === 0) return null;
  if (!(SEAT_CAP_FLOOR <= n && n <= SEAT_CAP_CEILING)) {
    return `${label}=${pyRepr(v)} is outside [${SEAT_CAP_FLOOR}, ${SEAT_CAP_CEILING}] (or 0 to disable the semaphore)`;
  }
  return null;
}

export function coerceSeatCap(v: JsonValue): number {
  return isNum(v) ? v : Number(strOrEmpty(v).trim());
}

/** A budget is `{"tokens": N}` and nothing else. */
export function budgetShapeErrors(b: JsonValue, where: string): string[] {
  if (!isJsonObject(b)) return [`budget at ${where} must be an object like {"tokens": 200000}`];
  const errs: string[] = [];
  for (const k of keysNotIn(b, BUDGET_KEYS)) {
    errs.push(`budget.${k} at ${where} unknown; RunBudget is a tokens-only cap (USD is excluded per the repo cost-trust law)`);
  }
  if (!("tokens" in b)) {
    if (errs.length === 0) errs.push(`budget at ${where} must carry a positive integer tokens cap`);
  } else if (!isPyInt(b["tokens"]) || b["tokens"] <= 0) {
    errs.push(`budget.tokens at ${where} must be a positive integer (got ${pyRepr(b["tokens"])})`);
  }
  return errs;
}

const RETRY_BOUNDS: Readonly<Record<string, number>> = { transient: 8, bounded: 8 };
const RETRY_SHAPE_MSG = (v: JsonValue): string =>
  `retry ${pyRepr(v)} invalid: an object with optional integer keys ` +
  `${jsonList(Object.keys(RETRY_BOUNDS).sort())}, each within its own bound ` +
  `{"bounded": 8, "transient": 8} (0 disables that ladder; transient = api_calls==0 re-spawns, ` +
  "bounded = resume re-drive after a progressed death)";

/** The node/defaults `{transient?, bounded?}` ladder block. */
export function retryBlockErrors(v: JsonValue, field: string): GraphError[] {
  if (!isJsonObject(v) || Object.keys(v).length === 0) return [{ node: null, field, msg: RETRY_SHAPE_MSG(v) }];
  const stray = keysNotIn(v, Object.keys(RETRY_BOUNDS));
  const [first] = stray;
  if (first !== undefined) return [{ node: null, field, msg: wrongKey(first, Object.keys(RETRY_BOUNDS), "retry", RETRY_SHAPE_MSG(v)) }];
  const errs: GraphError[] = [];
  for (const k of Object.keys(v).sort()) {
    const x = v[k];
  // `hasOwn`, not `in`: an author key named `constructor` is otherwise answered by the prototype.
    if (!Object.hasOwn(RETRY_BOUNDS, k) || !isPyInt(x) || x < 0 || x > RETRY_BOUNDS[k]!) {
      errs.push({ node: null, field, msg: `retry.${k} ${pyRepr(x)} invalid: must be an integer 0..${RETRY_BOUNDS[k]}` });
    }
  }
  return errs;
}

const CAP_CEILINGS = { timeout: 86400, max_turns: 200 } as const;

/** A turn cap is a whole number too: the parse drops one that is not, and the agent would run with no cap at all. */
export function capBoundErrors(values: Dict, report: (field: string, msg: string) => void): void {
  for (const k of Object.keys(CAP_CEILINGS) as (keyof typeof CAP_CEILINGS)[]) {
    const hi = CAP_CEILINGS[k];
    const v = values[k];
    if (v !== undefined && v !== null && (!isNum(v) || v <= 0 || v > hi)) {
      report(k, `${k} ${pyRepr(v)} exceeds cap ${hi} (must be a number in (0, ${hi}])`);
    } else if (k === "max_turns" && isNum(v) && !isPyInt(v)) {
      report(k, `max_turns ${pyRepr(v)} must be a whole number of turns`);
    }
  }
}

/** The caller owns the field name it reports. */
export function reasoningLevelError(value: JsonValue | undefined, env: ValidateEnv): string | null {
  if (value === undefined || value === null) return null;
  if (env.reasoningLevels.includes(value as string)) return null;
  return `reasoning ${pyRepr(value)} invalid; allowed: ${pyList(env.reasoningLevels)}`;
}

/** A present `provider` is a bare id and it names a model. */
export function providerErrors(declared: Dict, report: (field: string, msg: string) => void): void {
  if (!("provider" in declared)) return;
  const p = declared["provider"];
  if (!isStr(p) || p === "" || p.trim() !== p) report("provider", "provider must be a non-empty provider id without surrounding whitespace");
  const m = declared["model"];
  if (!isStr(m) || m.trim() === "") report("provider", "provider requires a non-empty model");
}

/** The rung ceiling of the fallback ladder: every rung past the first is one extra spawn. */
const FALLBACK_RUNG_CAP = 8;

export function fallbackModelErrors(declared: Dict, report: (field: string, msg: string) => void): void {
  if (!("fallback_models" in declared)) return;
  const fm = declared["fallback_models"];
  if (!isArr(fm) || fm.length === 0 || !fm.every((x) => isStr(x) && x.trim() !== "")) {
    report("fallback_models", "fallback_models must be a non-empty list of non-empty model-id strings");
  } else if (fm.length > FALLBACK_RUNG_CAP) {
    report("fallback_models", `fallback_models has ${fm.length} rungs; the billing cap is ${FALLBACK_RUNG_CAP} (every rung is one extra spawn)`);
  }
}

// The halves differ: the root's is the run-wide default, a node's points at the node it refuses.
const WAKE_TIER_PROSE = {
  node: "(full = every notice about this node wakes; quiet = its fan-out straggler observation records without waking; silent = its node-subject notices record, including this gate's own hold)",
  graph: "(full = wake on every notice about a node; quiet = that node's straggler observation records without waking; silent = its node-subject notices record, including a gate's own hold). Run-terminal wakes are never tiered.",
} as const;

/** `wake_tier` PRESENT is what matters, so a key holding a non-tier (including `null`) is refused. */
export function wakeTierError(declared: Dict, scope: keyof typeof WAKE_TIER_PROSE): string | null {
  if (!("wake_tier" in declared)) return null;
  const tier = declared["wake_tier"];
  if (isWakeTier(tier)) return null;
  return `wake_tier ${pyRepr(tier)} invalid: must be one of ${jsonList(WAKE_TIERS)} ${WAKE_TIER_PROSE[scope]}`;
}

export const PROPERTY_SCHEMA_MSG = "property schema must be an object";

const SCHEMA_KEYWORD_MSG = "unsupported schema keyword; supported: type, required, properties, items, description, enum, minItems, minLength, maxItems — a constraint the harvester cannot enforce here (integer bounds, patterns) belongs in the description prose: an advisory ceiling beats a silent pass";
const BOUND_KEYWORDS = [["minItems", "array"], ["minLength", "string"], ["maxItems", "array"]] as const;

export function schemaCheck(schema: Dict, field: string, report: (field: string, msg: string) => void): void {
  for (const k of keysNotIn(schema, SCHEMA_KEYWORDS)) report(`${field}.${k}`, SCHEMA_KEYWORD_MSG);
  if ("type" in schema && !["object", "array", "string", "number", "integer", "boolean"].includes(strOrEmpty(schema["type"]))) {
    report(`${field}.type`, "unsupported schema type");
  }
  if ("required" in schema && (!isArr(schema["required"]) || !schema["required"].every(isStr))) report(`${field}.required`, "required must be a list of strings");
  if ("enum" in schema) {
    const en = schema["enum"];
    const et = schema["type"];
    if (!isArr(en) || en.length === 0) report(`${field}.enum`, "enum must be a non-empty list of non-empty strings");
    else if (et === "string" && !en.every((x) => isStr(x) && x !== "")) report(`${field}.enum`, "enum members must be a list of non-empty strings");
    else if (et === "boolean" && !en.every(isBool)) report(`${field}.enum`, "enum members must be a list of booleans");
    else if (et === "integer" && !en.every(isPyInt)) report(`${field}.enum`, "enum members must be a list of integers (bool is never a member)");
    else if (et !== "string" && et !== "boolean" && et !== "integer") report(`${field}.enum`, "enum is only legal on type:'string', 'boolean' or 'integer' (the harvester enforces membership there only)");
  }
  for (const [kw, want] of BOUND_KEYWORDS) {
    if (kw in schema) {
      const mv = schema[kw];
      if (!isPyInt(mv) || mv < 0) report(`${field}.${kw}`, `${kw} must be a non-negative integer`);
      else if (schema["type"] !== want) report(`${field}.${kw}`, `${kw} is only legal on type:'${want}' (the harvester enforces it only there)`);
    }
  }
  const mi = schema["minItems"];
  const ma = schema["maxItems"];
  if (isPyInt(mi) && mi >= 0 && isPyInt(ma) && ma >= 0 && mi > ma) report(`${field}.maxItems`, `unsatisfiable range: minItems ${mi} > maxItems ${ma}`);
  const props = schema["properties"];
  if (props !== undefined) {
    if (!isJsonObject(props)) report(`${field}.properties`, "properties must be an object");
    else {
      for (const [k, sub] of Object.entries(props)) {
        if (isJsonObject(sub)) schemaCheck(sub, `${field}.properties.${k}`, report);
        else report(`${field}.properties.${k}`, PROPERTY_SCHEMA_MSG);
      }
    }
  }
  if ("items" in schema) {
    if (!isJsonObject(schema["items"])) report(`${field}.items`, "items schema must be an object");
    else schemaCheck(schema["items"], `${field}.items`, report);
  }
}