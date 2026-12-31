import assert from "node:assert/strict";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { rng, type Rng } from "../../core/test/support/gen.ts";
import type { Json } from "../src/json.ts";
import { keep } from "../src/library.ts";
import type { Request } from "../src/request.ts";
import { perform } from "../src/verbs.ts";
import { agent, box } from "./support/box.ts";

type Include = {
  readonly alias: string;
  readonly target: Spec;
  readonly exports: Readonly<Record<string, string>>;
};

type Spec = {
  readonly name: string;
  readonly own: readonly string[];
  readonly includes: readonly Include[];
};

/** A few distinct ids of `items`, chosen by `r`. */
function some(r: Rng, items: readonly string[], count: number): readonly string[] {
  const left = [...items];
  const picked: string[] = [];
  for (let n = 0; n < count && left.length > 0; n += 1) {
    const at = r.int(left.length);
    picked.push(...left.splice(at, 1));
  }
  return picked;
}

/** A saved graph of its own steps and, below `depth`, one or two includes of generated graphs. */
function genSpec(r: Rng, seed: number, depth: number, tag: string): Spec {
  const own = Array.from({ length: 1 + r.int(2) }, (_v, i) => `w${seed}${tag}n${i}`);
  const includes: Include[] = [];
  if (depth > 0) {
    for (let k = 0; k < 1 + r.int(2); k += 1) {
      const target = genSpec(r, seed, depth - 1, `${tag}${k}`);
      const alias = `a${tag}x${k}`;
      const exports: Record<string, string> = {};
      if (r.chance(0.4)) {
        for (const [m, id] of some(r, expanded(target), 1 + r.int(2)).entries()) exports[id] = `e${seed}${tag}x${k}s${m}`;
      }
      includes.push({ alias, target, exports });
    }
  }
  return { name: `g${seed}${tag}`, own, includes };
}

/** The step ids that a graph around this one sees as steps of this include: its own and, under their alias, those of the graphs it includes. */
function expanded(spec: Spec): readonly string[] {
  return [...spec.own, ...spec.includes.flatMap(({ alias, target }) => expanded(target).map((id) => `${alias}__${id}`))];
}

/** The top graph: generated steps and includes of generated saved graphs, one of which always exports a step. */
function genTop(r: Rng, seed: number): { readonly own: readonly string[]; readonly includes: readonly Include[] } {
  const own = Array.from({ length: 1 + r.int(2) }, (_v, i) => `o${seed}n${i}`);
  const first = genSpec(r, seed, r.int(3), "t0");
  const includes: Include[] = [{ alias: "atx0", target: first, exports: {} }];
  if (r.chance(0.5)) {
    const target = r.chance(0.4) ? first : genSpec(r, seed, r.int(3), "t1");
    const exports: Record<string, string> = {};
    if (r.chance(0.4)) {
      for (const [m, id] of some(r, expanded(target), 1 + r.int(2)).entries()) exports[id] = `e${seed}tx1s${m}`;
    }
    includes.push({ alias: "atx1", target, exports });
  }
  // One top-level include always exports a step, so the refusal shows the form that also names its exported name.
  const exported: Record<string, string> = {};
  for (const [m, id] of some(r, expanded(first), 1 + r.int(2)).entries()) exported[id] = `e${seed}tx0s${m}`;
  includes[0] = { alias: "atx0", target: first, exports: exported };
  return { own, includes };
}

/** The saved graphs that a top graph's includes read, by library name. */
function savedOf(tree: { readonly includes: readonly Include[] }): Map<string, Json> {
  const saved = new Map<string, Json>();
  const walk = (spec: Spec): void => {
    for (const { target } of spec.includes) walk(target);
    const include = spec.includes.map(({ alias, target, exports }) => ({
      as: alias, use: target.name, ...(Object.keys(exports).length === 0 ? {} : { exports }),
    }));
    saved.set(spec.name, { nodes: spec.own.map((id) => agent(id)), ...(include.length === 0 ? {} : { include }) });
  };
  for (const { target } of tree.includes) walk(target);
  return saved;
}

/** The sentence the refusal owes when `name` is a step that only the includes have, in the order the graph lists them, or none when no include has it. */
function sentences(tree: { readonly includes: readonly Include[] }, name: string): readonly string[] {
  const says: string[] = [];
  for (const { alias, target, exports } of tree.includes) {
    if (!expanded(target).includes(name)) continue;
    const id = `${alias}__${name}`;
    const as = Object.entries(exports).find(([step]) => `${alias}__${step}` === id)?.[1];
    says.push(`'${name}' is a step of the include '${alias}': outside of it, it is '${id}'${as === undefined ? "" : ` or '${as}'`}`);
  }
  return says;
}

const includeJson = (tree: { readonly includes: readonly Include[] }): readonly Json[] =>
  tree.includes.map(({ alias, target, exports }) => ({
    as: alias, use: target.name, ...(Object.keys(exports).length === 0 ? {} : { exports }),
  }));

/** Every place the grammar takes a step id, each a graph that is valid but for the one reference to `bad`. */
function badPlaces(tree: { readonly own: readonly string[]; readonly includes: readonly Include[] }, bad: string): Readonly<Record<string, Json>> {
  const include = includeJson(tree);
  const own = tree.own.map((id) => agent(id));
  const valid = tree.own[0] as string;
  const withOwn = (...extra: readonly Json[]): readonly Json[] => [...own, ...extra];
  return {
    after: { name: "g", include, nodes: withOwn(agent("last", { after: [bad] })) },
    order_only: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], order_only: [bad] })) },
    inputs: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], inputs: [`${bad}.ok`] })) },
    when: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], when: `out.${bad}.ok == true` })) },
    requires: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], requires: { [bad]: ["ok"] } })) },
    keys: { name: "g", include, nodes: withOwn({ id: "last", type: "join", after: [valid], keys: { k: `${bad}.ok` } }) },
    items_from: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], fanout: { items_from: `${bad}.list`, goal: "Do {item}." } })) },
    rework: { name: "g", include, nodes: withOwn(agent("last", { rework: { to: bad, max_iters: 1 } })) },
    result: { name: "g", include, nodes: withOwn(agent("last")), result: bad },
    on_exit: { name: "g", include, nodes: withOwn(agent("last")), on_exit: bad },
    on_fail: { name: "g", include, nodes: withOwn(agent("last", { on_fail: bad })) },
    alternate_validation: { name: "g", include, nodes: withOwn(agent("last", { after: [valid], when: `out.${valid}.ok == true`, alternate_validation: bad })) },
    consolidate: { name: "g", include, nodes: withOwn(agent("last", { consolidate: { from: bad } })) },
    by: {
      name: "g", params: { MODE: { kind: "tune", domain: ["a", "b"], default: "a" } }, include,
      nodes: withOwn(agent("last", { goal: "{run.MODE}", by: { MODE: { a: { after: [bad] } } } })),
    },
  };
}

test("a refusal naming a step only an include has ends with where that step is and what it is called here, and one naming no such step never does", async () => {
  const at = box({});
  const previous = process.env["WEEF_HOME"];
  process.env["WEEF_HOME"] = at.home;
  const no = async (graph: Json): Promise<string> => {
    const done = await Effect.runPromise(Effect.result(perform({ action: "validate", graph } as Request, { owner: undefined, approve: undefined })));
    assert.ok(Result.isFailure(done), `not refused: ${JSON.stringify(graph)}`);
    assert.equal(done.failure.code, 2, done.failure.message);
    return done.failure.message;
  };
  let checked = 0;
  let absent = 0;
  let shared = 0;
  let exportedName = 0;
  let deep = 0;
  let direct = 0;
  let innerAlias = 0;
  try {
    for (let seed = 1; seed <= 48; seed += 1) {
      const r = rng(seed);
      const tree = genTop(r, seed);
      for (const [name, graph] of savedOf(tree)) await Effect.runPromise(keep(name, { graph, meta: {} }, {}));
      // A name that only the includes have, at the boundary of a top-level include.
      const inner = some(r, expanded(tree.includes[0]!.target), 1)[0] as string;
      const owes = sentences(tree, inner);
      assert.ok(owes.length > 0, `seed ${String(seed)}: no include has '${inner}'`);
      if (owes.length > 1) shared += 1;
      if (owes.some((one) => one.includes(" or '"))) exportedName += 1;
      if (inner.includes("__")) deep += 1;
      else direct += 1;
      for (const [place, graph] of Object.entries(badPlaces(tree, inner))) {
        const message = await no(graph);
        const suffix = `. ${owes.join(". ")}`;
        assert.ok(message.endsWith(suffix), `seed ${String(seed)} ${place}: expected '${suffix}', got '${message}'`);
        assert.equal(message.split("is a step of the include").length - 1, owes.length, `seed ${String(seed)} ${place}: ${message}`);
        assert.ok(message.slice(0, -suffix.length).includes(inner), `seed ${String(seed)} ${place}: the refusal names no step: ${message}`);
        checked += 1;
      }
      // A refusal whose reference is not inside an include names no include's step.
      const ghost = `u${seed}ghost`;
      // A name inside quotes in `when` is no reference; the misspelt key is the refusal that is asked for.
      const negatives: (readonly [string, Json])[] = [
        ["no include", { name: "g", nodes: [agent("last", { after: [ghost] })] }],
        ["unknown to every include", { name: "g", include: includeJson(tree), nodes: [...tree.own.map((id) => agent(id)), agent("last", { after: [ghost] })] }],
        ["a step of the graph itself", { name: "g", include: includeJson(tree), nodes: [...tree.own.map((id) => agent(id)), agent(inner), agent("last", { after: [inner, ghost] })] }],
        ["paired with a quoted text", { name: "g", include: includeJson(tree), nodes: [...tree.own.map((id) => agent(id)), agent("last", { after: [tree.own[0] as string], when: `out.${tree.own[0] as string}.ok == true and 'out.${inner}' != 'zzz'`, timout: 5 })] }],
      ];
      const exported = Object.entries(tree.includes[0]!.exports)[0];
      if (exported !== undefined) {
        negatives.push(["by an exported name", { name: "g", include: includeJson(tree), nodes: [...tree.own.map((id) => agent(id)), agent("user", { after: [exported[1]] }), agent("last", { after: [ghost] })] }]);
      }
      const nested = tree.includes[0]!.target.includes[0];
      if (nested !== undefined) {
        negatives.push(["a name under an inner alias only", { name: "g", include: includeJson(tree), nodes: [...tree.own.map((id) => agent(id)), agent("last", { after: [nested.target.own[0] as string] })] }]);
        innerAlias += 1;
      }
      for (const [place, graph] of negatives) {
        const message = await no(graph);
        assert.ok(!message.includes("is a step of the include"), `seed ${String(seed)} ${place}: ${message}`);
        absent += 1;
      }
    }
  } finally {
    if (previous === undefined) delete process.env["WEEF_HOME"];
    else process.env["WEEF_HOME"] = previous;
  }
  assert.equal(checked, 48 * 14);
  assert.ok(absent >= 48 * 5, `absent ${String(absent)}`);
  assert.ok(shared > 0 && exportedName > 0 && deep > 0 && direct > 0 && innerAlias > 0,
    `coverage: shared ${String(shared)}, exported ${String(exportedName)}, deep ${String(deep)}, direct ${String(direct)}, inner alias ${String(innerAlias)}`);
});
