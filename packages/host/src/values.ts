import * as Result from "effect/Result";
import { isObject, type Json } from "./json.ts";
import { Refused } from "./refused.ts";

const REF = /\{run\.([^{}]*)\}/gu;

/** `core` says that core fills that place itself. In any other place `{run.KEY}` is data, and stays. */
function withTexts(step: Json, change: (text: string, core: boolean) => string): Json {
  const some = (holder: Json, keys: readonly string[], core: boolean): Json =>
    ({ ...holder, ...Object.fromEntries(keys.flatMap((key) => {
      const text = holder[key];
      return typeof text === "string" ? [[key, change(text, core)]] : [];
    })) });
  const each = (list: unknown): unknown => Array.isArray(list) ? list.map((text: unknown) => typeof text === "string" ? change(text, false) : text) : list;
  const { type, options, wait, fanout, bead_close: close } = step;
  return {
    ...some(some(step, ["goal", "context", "question", "profile", "repo"], true), type === "echo" ? ["output"] : [], false),
    ...(options === undefined ? {} : { options: each(options) }),
    ...(isObject(wait) && "until_argv" in wait ? { wait: { ...wait, until_argv: each(wait["until_argv"]) } } : {}),
    ...(isObject(close) ? { bead_close: some(close, ["store", "id", "actor"], false) } : {}),
    ...(isObject(fanout) ? { fanout: {
      ...some(fanout, ["goal"], true),
      ...(Array.isArray(fanout["items"]) ? { items: fanout["items"].map((item: unknown) => isObject(item) ? some(item, ["goal"], true) : item) } : {}),
    } } : {}),
  };
}

const stepsOf = ({ nodes }: Json): readonly unknown[] => Array.isArray(nodes) ? nodes : [];

export function keysOf(graph: Json): readonly string[] {
  const keys = new Set<string>();
  const look = (text: string): string => {
    for (const [, key = ""] of text.matchAll(REF)) keys.add(key);
    return text;
  };
  const { defaults } = graph;
  if (isObject(defaults)) {
    const context = defaults["context"];
    if (typeof context === "string") look(context);
  }
  for (const step of stepsOf(graph)) if (isObject(step)) withTexts(step, look);
  return [...keys].sort();
}

export const filled = (step: Json, values: Json): Json => withTexts(step, (text) => put(text, values));

const put = (text: string, values: Json): string => text.replace(REF, (whole, key: string) => Object.hasOwn(values, key) ? String(values[key]) : whole);

function ownValues({ params, run_context: contract }: Json): Json {
  if (isObject(params)) {
    return Object.fromEntries(Object.entries(params).flatMap(([key, slot]) => {
      const fallback = isObject(slot) ? slot["default"] : undefined;
      return isObject(slot) && Object.hasOwn(slot, "default") ? [[key, fallback]] : [];
    }));
  }
  const defaults = isObject(contract) ? contract["defaults"] : undefined;
  return isObject(defaults) ? defaults : {};
}

export const valuesIn = (graph: Json, context: unknown): Json => ({ ...ownValues(graph), ...(isObject(context) ? context : {}) });

/** `default` is applied when a launch says none; `example` is a default only the saver said; `domain` is the list a `tune` slot
 * chooses from. */
export type Param = { readonly required: boolean; readonly desc?: string; readonly default?: string; readonly example?: string; readonly domain?: readonly string[] };

/** What a launch of a graph can say, by key. `declared` is what its saver said of the keys. */
export function paramsOf(graph: Json, declared: unknown): Readonly<Record<string, Param>> {
  const typed = isObject(graph["params"]) ? graph["params"] : undefined;
  const own = ownValues(graph);
  const said = typed ?? (isObject(declared) ? declared : {});
  return Object.fromEntries((typed === undefined ? keysOf(graph) : Object.keys(typed).sort()).map((key): [string, Param] => {
    const slot = said[key];
    const merged: Json = { ...(isObject(slot) ? slot : {}), ...(Object.hasOwn(own, key) ? { default: own[key] } : {}) };
    const desc = merged["desc"];
    const shown = merged["default"];
    const domain = merged["domain"];
    return [key, {
      required: !Object.hasOwn(own, key), ...(typeof desc === "string" ? { desc } : {}),
      ...(typeof shown === "string" && shown.trim() !== "" ? (Object.hasOwn(own, key) ? { default: shown } : { example: shown }) : {}),
      ...(Array.isArray(domain) && domain.every((one) => typeof one === "string") ? { domain } : {}),
    }];
  }));
}

export type Context = Json | string;

/** What core is handed of a library graph, where every key has a value; core fills agent texts, and what it would leave filled
 * here: an option, a check, an echo's text. */
export function bound(graph: Json, context: Context | undefined): Result.Result<{ readonly graph: Json; readonly context: Context | undefined }, Refused> {
  const { run_context: contract, ...rest } = graph;
  // Core refuses a text where the graph has a contract, and says what typed `params` lack.
  if (contract !== undefined && typeof context === "string") return Result.succeed({ graph, context });
  const given = valuesIn(graph, context);
  const missing = "params" in graph ? [] : keysOf(graph).filter((key) => !Object.hasOwn(given, key));
  if (missing.length > 0) {
    return Result.fail(new Refused(`library run_context must bind non-empty string values for: ${missing.join(", ")}; refused before any write or spawn`, 2, "missing_run_context_keys",
      { errors: missing.map((key) => ({ node: null, field: key, msg: `{run.${key}} has no value` })) }));
  }
  const nodes = stepsOf(graph).map((step) => isObject(step) ? withTexts(step, (text, core) => core ? text : put(text, given)) : step);
  // The contract is met. Core would look for its keys in texts that have their values by now.
  return Result.succeed({ graph: { ...rest, nodes }, context: typeof context === "string" ? context : Object.keys(given).length === 0 ? undefined : "params" in graph ? context : given });
}
