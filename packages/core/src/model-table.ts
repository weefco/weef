// Every command reads the seat's model table before its verb runs, so this file imports neither Effect nor a harness; a refusal is
// an `Error` whose message is the line its person is owed.
import { readFileSync } from "node:fs";
import type { ModelCatalog } from "./grammar/env.ts";
import { isJsonObject } from "./json.ts";

const MODEL_TABLE_VAR = "WEEF_MODEL_TABLE";

const NO_MODEL_NAMES: ModelCatalog = { defaultModel: null, aliases: {}, tiers: {}, providers: {}, forbiddenModels: [] };

/** One `{name: target}` block of the seat's table: a tier's empty target names nothing and is dropped,
 *  while an alias's is a declared alias that resolves to nothing, which the preflight must see to refuse it. */
function nameTargets(raw: unknown, block: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isJsonObject(raw)) throw new Error(`${MODEL_TABLE_VAR}: ${block} must be an object of name to target`);
  const out: Record<string, string> = {};
  for (const [name, target] of Object.entries(raw)) {
    if (typeof target !== "string") {
      throw new Error(`${MODEL_TABLE_VAR}: ${block}.${name} must name a model as a string`);
    }
    if (target.trim() === "" && block !== "aliases") continue;
    out[name] = target;
  }
  return out;
}

export function seatModelTable(env: Readonly<Record<string, string | undefined>>): ModelCatalog {
  const file = env[MODEL_TABLE_VAR]?.trim() ?? "";
  if (file === "") return NO_MODEL_NAMES;
  let table: unknown;
  try {
    table = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new Error(`${MODEL_TABLE_VAR} names ${file}, which is not readable JSON`);
  }
  if (!isJsonObject(table)) {
    throw new Error(`${MODEL_TABLE_VAR} names ${file}, which does not hold one JSON object`);
  }
  const declared = table["defaultModel"];
  if (declared !== undefined && declared !== null && typeof declared !== "string") {
    throw new Error(`${MODEL_TABLE_VAR}: defaultModel must be a model name or null`);
  }
  const declaredFloor = table["forbiddenModels"] ?? [];
  if (!Array.isArray(declaredFloor)) {
    throw new Error(`${MODEL_TABLE_VAR}: forbiddenModels must be a list of non-empty model names`);
  }
  const floor: string[] = [];
  for (const name of declaredFloor) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error(`${MODEL_TABLE_VAR}: forbiddenModels must be a list of non-empty model names`);
    }
    floor.push(name);
  }
  return {
    defaultModel: typeof declared === "string" && declared.trim() !== "" ? declared : null,
    aliases: nameTargets(table["aliases"], "aliases"),
    tiers: nameTargets(table["tiers"], "tiers"),
    providers: nameTargets(table["providers"], "providers"),
    forbiddenModels: floor,
  };
}
