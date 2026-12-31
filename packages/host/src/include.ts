// Puts saved graphs into one that names them, so that core judges and runs one plain graph.
import * as Result from "effect/Result";
import { isObject, type Json } from "./json.ts";
import { Refused } from "./refused.ts";
import { filled } from "./values.ts";

/** A name that the graph uses for a step it has not, while a graph that it includes has one: `says` where that is and what it is called here. */
export type Inner = { readonly name: string; readonly says: string };

export type Included = {
  readonly graph: Json;
  readonly names: readonly string[];
  readonly notes: readonly string[];
  readonly inner: readonly Inner[];
};

const KEYS = ["as", "use", "seeds", "exports", "after"];
/** No dot and no hyphen: the name becomes a part of ids that a `when` reads. */
const ALIAS = /^[A-Za-z0-9]\w{0,23}$/u;
/** No dot: what follows one in a reference is a path. */
const PUBLIC = /^[A-Za-z0-9][\w-]{0,63}$/u;
/** The most steps one graph may have, with all the graphs that it includes. */
const MOST_STEPS = 1000;
/** A step id is at most this long; an alias makes a step id longer. */
const MOST_ID_CHARS = 64;
/** What a saved graph says of itself and not of its steps. */
const ABOUT = ["nodes", "include", "name", "description", "grammar", "provenance"];

/** `saved` gives a graph of the library by its name. `within` are the names of the graphs around this one. */
export const withIncludes = (
  graph: Json,
  saved: (name: string) => Json | undefined,
  within: readonly string[] = [],
): Result.Result<Included, Refused> => {
  if (!("include" in graph)) return Result.succeed({ graph, names: [], notes: [], inner: [] });
  const { include, ...plain } = graph;
  return Result.gen(function* () {
    if (!Array.isArray(include) || include.length === 0) return yield* Result.fail(no(undefined, "include must be a non-empty list of {as, use, seeds?, exports?, after?}"));
    const own: readonly unknown[] = Array.isArray(graph["nodes"]) ? graph["nodes"] as unknown[] : [];
    const title = typeof graph["name"] === "string" ? ` '${graph["name"]}'` : "";
    if (own.length > MOST_STEPS) return yield* Result.fail(no(undefined, `this graph${title} has ${String(own.length)} steps, and one graph may have at most ${String(MOST_STEPS)}`));
    const included: { readonly step: Json; readonly after: readonly unknown[] }[] = [];
    const ids = new Set<unknown>(own.map((step) => isObject(step) ? step["id"] : undefined));
    const names: string[] = [];
    const notes: string[] = [];
    const aliases = new Map<string, ReadonlySet<unknown>>();
    const exported = new Map<string, { readonly alias: string; readonly id: string }>();
    for (const one of include as readonly unknown[]) {
      if (!isObject(one)) return yield* Result.fail(no(undefined, "each include is an object {as, use, seeds?, exports?, after?}"));
      const { as: alias, use, seeds = {}, exports: names_ = {}, after = [] } = one;
      const strange = Object.keys(one).filter((key) => !KEYS.includes(key));
      if (typeof alias !== "string" || !ALIAS.test(alias)) return yield* Result.fail(no(undefined, `invalid alias ${JSON.stringify(alias)}: letters, digits and _, at most 24`));
      if (strange.length > 0) return yield* Result.fail(no(alias, `it has 'as', 'use', 'seeds', 'exports' and 'after', and not ${strange.join(", ")}: a step in it is named '${alias}__<id>'`));
      if (aliases.has(alias)) return yield* Result.fail(no(alias, "two includes have this alias"));
      if (typeof use !== "string") return yield* Result.fail(no(alias, "'use' names a graph of the library"));
      if (within.includes(use)) return yield* Result.fail(no(alias, `the graphs include each other in a circle: ${[...within, use].join(" -> ")}`));
      if (!isObject(seeds) || Object.values(seeds).some((value) => typeof value !== "string" || value.trim() === "" || /[{}]/u.test(value))) {
        return yield* Result.fail(no(alias, "seeds is a map of non-empty texts without braces"));
      }
      if (!isObject(names_)) return yield* Result.fail(no(alias, `exports is a map from a step id of '${use}' to its name in this graph`));
      if (!Array.isArray(after)) return yield* Result.fail(no(alias, "after is a list of step ids"));
      const found = saved(use);
      const inner = found === undefined
        ? yield* Result.fail(no(alias, `unknown library entry '${use}'`))
        : yield* withIncludes(found, saved, [...within, use]);
      const lost = Object.keys(inner.graph).filter((key) => !ABOUT.includes(key));
      if (lost.includes("model_policy")) return yield* Result.fail(no(alias, `'${use}' has a model_policy, which would not hold here: put it into the graph around it`));
      if (lost.length > 0) notes.push(`include '${alias}': ${lost.join(", ")} of '${use}' ${lost.length === 1 ? "is" : "are"} left out: the run has what the graph around it says`);
      const theirs = new Set<unknown>();
      aliases.set(alias, theirs);
      const innerNodes = Array.isArray(inner.graph["nodes"]) ? inner.graph["nodes"] as readonly unknown[] : [];
      const total = own.length + included.length + innerNodes.length;
      if (total > MOST_STEPS) {
        return yield* Result.fail(no(alias, `this graph${title} with '${use}' (${String(innerNodes.length)} steps) would have ${String(total)} steps, and one graph may have at most ${String(MOST_STEPS)}`));
      }
      for (const step of innerNodes) {
        if (!isObject(step)) return yield* Result.fail(no(alias, `'${use}' has a step that is no object`));
        const mine = renamed(filled(step, seeds), (ref) => `${alias}__${ref}`);
        if (typeof mine["id"] === "string" && mine["id"].length > MOST_ID_CHARS) {
          return yield* Result.fail(no(alias, `step '${String(step["id"])}' of '${use}' becomes '${mine["id"]}' under the alias: ${String(mine["id"].length)} characters, and a step id is at most ${String(MOST_ID_CHARS)} — use a shorter alias`));
        }
        if (ids.has(mine["id"])) return yield* Result.fail(no(alias, `the step id '${String(mine["id"])}' is there already: rename that step or the alias`));
        ids.add(mine["id"]);
        theirs.add(step["id"]);
        const first = !Array.isArray(step["after"]) || step["after"].length === 0;
        included.push({ step: mine, after: first ? after : [] });
      }
      for (const [id, name] of Object.entries(names_)) {
        if (!theirs.has(id)) return yield* Result.fail(no(alias, `exports names '${id}', and '${use}' has no such step`));
        if (typeof name !== "string" || !PUBLIC.test(name)) return yield* Result.fail(no(alias, `exports gives '${id}' the name ${JSON.stringify(name)}: letters, digits, _ and -, at most 64`));
        if (exported.has(name)) return yield* Result.fail(no(alias, `exports gives the name '${name}' a second time`));
        exported.set(name, { alias, id: `${alias}__${id}` });
      }
      names.push(use, ...inner.names);
      notes.push(...inner.notes);
    }
    // Only now are all names known: which include comes first must not decide what a name means.
    for (const [name, { alias, id }] of exported) {
      if (name !== id && (ids.has(name) || aliases.has(name))) {
        return yield* Result.fail(no(alias, `exports gives the name '${name}', which a step or an include has already`));
      }
      const near = [...ids].find((one) => typeof one === "string" && one.startsWith(`${name}.`));
      if (near !== undefined) return yield* Result.fail(no(alias, `exports gives the name '${name}', and this graph has a step '${String(near)}': a path that begins so would fit both. Rename one of the two`));
    }
    const missed = new Map<string, Inner>();
    const known = (ref: string): string => {
      const head = ref.split(".", 1)[0] ?? "";
      // The id of a step may have a dot in it, and so may the path behind it.
      const heads = ref.split(".").map((_, at, all) => all.slice(0, at + 1).join("."));
      if (!exported.has(head) && !heads.some((name) => ids.has(name))) for (const [alias, theirs] of aliases) {
        const name = heads.findLast((one) => theirs.has(one));
        if (name === undefined) continue;
        const id = `${alias}__${name}`;
        const [as] = [...exported].find(([, step]) => step.id === id) ?? [];
        missed.set(id, { name, says: `'${name}' is a step of the include '${alias}': outside of it, it is '${id}'${as === undefined ? "" : ` or '${as}'`}` });
      }
      return `${exported.get(head)?.id ?? head}${ref.slice(head.length)}`;
    };
    const one = (ref: unknown): unknown => typeof ref === "string" ? known(ref) : ref;
    const nodes = [
      ...own.map((step) => isObject(step) ? renamed(step, known) : step),
      ...included.map(({ step, after }) => after.length === 0 ? step : { ...step, after: after.map(one) }),
    ];
    return {
      graph: {
        ...plain,
        ...("result" in plain ? { result: one(plain["result"]) } : {}),
        ...("on_exit" in plain ? { on_exit: one(plain["on_exit"]) } : {}),
        nodes,
      },
      names,
      notes,
      inner: [...missed.values()],
    };
  });
};

/** A no in the shape of the door's, for the graph is what is wrong. */
function no(alias: string | undefined, why: string): Refused {
  const [node, msg] = alias === undefined ? ["include:", why] : [`include:${alias}`, `include '${alias}': ${why}`];
  return new Refused(`graph invalid: node ${node}: ${msg}`, 2, "graph_invalid", { errors: [{ node, field: "include", msg }] });
}

/** Renames a step and every step it names by `to`; under an alias `to` also changes ids the graph does not have so the door
 *  misses them. */
function renamed(step: Json, to: (ref: string) => string): Json {
  const id = (name: unknown): unknown => typeof name === "string" ? to(name) : name;
  const ids = (names: unknown): unknown => Array.isArray(names) ? names.map(id) : names;
  const inside = (key: string, change: (holder: Json) => Json): Json => isObject(step[key]) ? { [key]: { ...step[key], ...change(step[key]) } } : {};
  const at = (holder: Json, key: string, change: (value: unknown) => unknown): Json => key in holder ? { [key]: change(holder[key]) } : {};
  const { requires, keys, on_fail: onFail, when } = step;
  return {
    ...step, ...("id" in step ? { id: id(step["id"]) } : {}), ...at(step, "after", ids), ...at(step, "order_only", ids), ...at(step, "inputs", ids), ...at(step, "alternate_validation", id),
    ...(isObject(requires) ? { requires: Object.fromEntries(Object.entries(requires).map(([name, paths]) => [to(name), paths])) } : {}),
    ...(isObject(keys) ? { keys: Object.fromEntries(Object.entries(keys).map(([label, ref]) => [label, id(ref)])) } : {}),
    ...(typeof onFail === "string" && onFail !== "skip" && onFail !== "abort" ? { on_fail: id(onFail) } : {}),
    // A quoted text in it is no reference.
    ...(typeof when === "string" ? { when: when.replace(/(["'])(?:\\.|(?!\1)[^\\])*\1|\bout\.([A-Za-z0-9_][\w-]*)/gu, (found, _quote, name?: string) => name === undefined ? found : `out.${to(name)}`) } : {}),
    ...inside("consolidate", (holder) => at(holder, "from", id)), ...inside("rework", (holder) => at(holder, "to", id)),
    ...inside("fanout", (holder) => ({
      ...at(holder, "items_from", id),
      ...at(holder, "ledger", (rows) => Array.isArray(rows) ? rows.map((row: unknown) => isObject(row) ? { ...row, ...at(row, "source", id) } : id(row)) : rows),
    })),
    // `by` holds patches of node fields, under a slot and a case, and their references are to this step's graph.
    ...inside("by", (holder) => Object.fromEntries(Object.entries(holder).map(([slot, cases]) => [slot, isObject(cases)
      ? Object.fromEntries(Object.entries(cases).map(([name, patch]) => [name, isObject(patch) ? renamed(patch, to) : patch]))
      : cases]))),
  };
}
