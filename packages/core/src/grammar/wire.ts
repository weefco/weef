import { createHash } from "node:crypto";
import type { JsonValue } from "./types.ts";
import { isJsonObject, pyRepr } from "../json.ts";
import { closest } from "../near.ts";
import type { GraphError } from "./errors.ts";
import type { JsonObject, NodeId, RunKey } from "./types.ts";

// Parity weight, not decoration: a JSON document distinguishes an explicit null from an absent key, prints differently from
// `JSON.stringify`, and has its own truthiness, so `String(value)` or `value !== undefined` prints a row the parity gate cannot
// match.
export function hasKey(node: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(node, key);
}

export function declaredNonNull(node: Readonly<Record<string, unknown>>, key: string): unknown {
  return hasKey(node, key) && node[key] !== null ? node[key] : undefined;
}

export function isStr(v: unknown): v is string {
  return typeof v === "string";
}

export function isNum(v: unknown): v is number {
  return typeof v === "number";
}

export function isBool(v: unknown): v is boolean {
  return typeof v === "boolean";
}

export function isArr(v: unknown): v is JsonValue[] {
  return Array.isArray(v);
}

export function blank(v: unknown): boolean {
  return !isStr(v) || v.trim() === "";
}

export function truthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
  if (isArr(v)) return v.length > 0;
  if (isJsonObject(v)) return Object.keys(v).length > 0;
  return true;
}

export function jsonList(items: readonly string[]): string {
  return `[${items.map((i) => JSON.stringify(i)).join(", ")}]`;
}

export function stringWhenPresent(node: string, key: string, value: unknown): GraphError | null {
  if (isStr(value)) return null;
  return { node: nodeId(node), field: key, msg: `${key} ${pyRepr(value as JsonValue | undefined)} must be a string` };
}

export type Dict = JsonObject;

export function isPyInt(v: unknown): v is number {
  return isNum(v) && Number.isInteger(v);
}
export function obj(v: unknown): Dict | undefined {
  return isJsonObject(v) ? v : undefined;
}
export function arr(v: unknown): readonly JsonValue[] {
  return isArr(v) ? v : [];
}
export function strOrEmpty(v: unknown): string {
  return typeof v === "string" ? v : "";
}
export function keysNotIn(v: Dict, allowed: Iterable<string>): string[] {
  const ok = new Set(allowed);
  return Object.keys(v)
    .filter((k) => !ok.has(k))
    .sort();
}
/** The refusal of a key outside a closed set: the nearest allowed key when one is near, else the caller's `list`. */
export function wrongKey(key: string, allowed: readonly string[], about: string, list: string): string {
  const hit = closest(key, allowed);
  return hit === undefined ? list : `unknown key '${key}' for ${about}: did you mean '${hit}'?`;
}

export function sortedOf(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

export function nodeId(s: string): NodeId {
  return s as NodeId;
}
export function runKey(s: string): RunKey {
  return s as RunKey;
}

/** The engine's name for a child is its node's id, never what the harness calls the task. */
export function childKeyOf<K extends string>(node: NodeId): K {
  const key = String(node);
  // `spawnKeyOf` in `src/engine/run-state.ts` joins a node and an item index with this separator, so a node name holding one would
  // make two children answer to the same key.
  if (key.includes("#")) throw new TypeError(`a child key is a node id, and a node id holds no '#': ${key}`);
  return key as K;
}

/** The tree's one sha256, hashed over UTF-8 bytes, and the only reach at `node:crypto` below the shell. */
export function sha256Hex(bytes: Buffer | string): string {
  const raw = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return createHash("sha256").update(raw).digest("hex");
}
