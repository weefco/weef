import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { withIncludes } from "../src/include.ts";
import type { Json } from "../src/json.ts";
import { keep, savedGraph, whole } from "../src/library.ts";
import { Refused } from "../src/refused.ts";
import { box, agent } from "./support/box.ts";

const include = (graph: Json, saved: (name: string) => Json | undefined, within: readonly string[] = []): Json => {
  const done = withIncludes(graph, saved, within);
  assert.ok(Result.isSuccess(done), Result.isFailure(done) ? done.failure.message : "");
  return done.success.graph;
};
const refused = (graph: Json, saved: (name: string) => Json | undefined, within: readonly string[] = []): Refused => {
  const done = withIncludes(graph, saved, within);
  assert.ok(Result.isFailure(done), "it was taken");
  return done.failure;
};
const at = (nodes: readonly Json[], id: string): Json => nodes.find((step) => step["id"] === id) as Json;

/** A generated graph of a few steps with references of every kind, and the saves it may name. */
function seeded(seed: number): { readonly graph: Json; readonly saves: Readonly<Record<string, Json>> } {
  let state = seed;
  const next = (most: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % most;
  };
  const ids = ["one", "two", "three", "four"];
  const steps: Json[] = ids.map((id, at) => {
    const step: Record<string, unknown> = { id, type: "agent", goal: `Report {run.K} at ${id}.` };
    const earlier = ids.slice(0, at);
    if (earlier.length > 0 && next(2) === 0) step["after"] = [earlier[next(earlier.length)]];
    if (earlier.length > 0 && next(3) === 0) step["inputs"] = [`${earlier[0] ?? "one"}.ok`];
    if (earlier.length > 0 && next(3) === 0) step["when"] = `out.${earlier[0] ?? "one"}.ok == true and "out.${earlier[0] ?? "one"}" != "zzz"`;
    if (earlier.length > 0 && next(4) === 0) step["requires"] = { [earlier[0] ?? "one"]: ["ok"] };
    if (next(4) === 0) step["fanout"] = { items: ["x"], items_from: earlier[0] ?? "one", goal: "Item {item} of {run.K}." };
    return step;
  });
  const saves: Record<string, Json> = { child: { nodes: steps } };
  if (next(2) === 0) saves["grand"] = { nodes: [agent("top", { goal: "Top {run.K}." })], include: [{ as: "c", use: "child", seeds: { K: "deep" } }] };
  const use = saves["grand"] !== undefined && next(2) === 0 ? "grand" : "child";
  const firstIn = use === "grand" ? "q__c__one" : "q__one";
  const graph: Json = {
    include: [{ as: "q", use, seeds: { K: "seeded" }, after: ["first"] }],
    nodes: [agent("first"), agent("last", { after: [firstIn], inputs: [`${firstIn}.ok`] })],
  };
  return { graph, saves };
}

/** Every name that a step of `graph` holds as a step id, in the places the grammar takes one. */
function referencesOf(graph: Json): readonly string[] {
  const found: string[] = [];
  const add = (value: unknown): void => { if (typeof value === "string") found.push(value); };
  for (const step of (graph["nodes"] as readonly Json[] ?? [])) {
    for (const key of ["after", "order_only", "inputs"]) {
      const list = step[key];
      if (Array.isArray(list)) for (const one of list) add(typeof one === "string" ? one.split(".", 1)[0] : one);
    }
    if (typeof step["when"] === "string") {
      // A quoted text in it is no reference.
      const bare = step["when"].replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/gu, "");
      for (const [, name] of bare.matchAll(/\bout\.([A-Za-z0-9_][\w-]*)/gu)) add(name);
    }
    if (typeof step["on_fail"] === "string" && step["on_fail"] !== "skip" && step["on_fail"] !== "abort") add(step["on_fail"]);
    const requires = step["requires"];
    if (typeof requires === "object" && requires !== null) for (const name of Object.keys(requires)) add(name);
  }
  return found;
}

test("an include puts its steps under its alias, fills its values, and its first steps wait for what the graph says", () => {
  const saves: Record<string, Json> = {
    child: { nodes: [agent("one", { goal: "Report one {run.K}." }), agent("two", { goal: "Report two.", after: ["one"], when: 'out.one.ok == true and "out.one" != "x"', inputs: ["one.ok"] })] },
  };
  const graph = include(
    { nodes: [agent("first"), agent("last", { after: ["q__two"] })], include: [{ as: "q", use: "child", seeds: { K: "seeded" }, after: ["first"] }] },
    (name) => saves[name],
  );
  const nodes = graph["nodes"] as readonly Json[];
  assert.deepEqual(nodes.map((step) => [step["id"], step["after"]]), [["first", undefined], ["last", ["q__two"]], ["q__one", ["first"]], ["q__two", ["q__one"]]]);
  assert.equal(nodes[2]?.["goal"], "Report one seeded.");
  assert.equal(nodes[3]?.["when"], 'out.q__one.ok == true and "out.one" != "x"');
  assert.deepEqual(nodes[3]?.["inputs"], ["q__one.ok"]);
});

test("names that an include exports are used by the graph around it wherever a step is named, and the first include may wait on the second", () => {
  const saves: Record<string, Json> = { child: { nodes: [agent("one", { goal: "Report one {run.K}." }), agent("two", { after: ["one"] })] } };
  const include_ = [
    { as: "late", use: "child", seeds: { K: "late" }, exports: { two: "end" }, after: ["first-word"] },
    { as: "early", use: "child", seeds: { K: "early" }, exports: { one: "first-word", two: "middle" } },
  ];
  const last = agent("last", { after: ["end", "middle"], inputs: ["end.ok"], requires: { middle: ["ok"] }, when: 'out.end.ok == true and "out.end" != "x"' });
  const graph = include({ nodes: [last], include: include_, result: "end" }, (name) => saves[name]);
  const nodes = graph["nodes"] as readonly Json[];
  assert.deepEqual(at(nodes, "last")["after"], ["late__two", "early__two"]);
  assert.deepEqual(at(nodes, "last")["inputs"], ["late__two.ok"]);
  assert.equal(at(nodes, "last")["when"], 'out.late__two.ok == true and "out.end" != "x"');
  assert.deepEqual(Object.keys(at(nodes, "last")["requires"] as object), ["early__two"]);
  assert.deepEqual(at(nodes, "late__one")["after"], ["early__one"]);
  assert.equal(graph["result"], "late__two");
});

test("a graph that includes a graph that includes another says what is in it and what it left out", () => {
  const saves: Record<string, Json> = {
    child: { nodes: [agent("one")], concurrency: 2 },
    grand: { nodes: [agent("top")], include: [{ as: "c", use: "child" }], description: "A grand graph." },
  };
  const done = withIncludes({ include: [{ as: "q", use: "grand" }], nodes: [agent("first")] }, (name) => saves[name]);
  assert.ok(Result.isSuccess(done));
  assert.deepEqual(done.success.names, ["grand", "child"]);
  assert.deepEqual(done.success.notes, [
    "include 'c': concurrency of 'child' is left out: the run has what the graph around it says",
  ]);
  assert.equal(((done.success.graph["nodes"] as readonly Json[]).find((step) => step["id"] === "q__top") ?? {})["description"], undefined);
  assert.deepEqual((done.success.graph["nodes"] as readonly Json[]).map((step) => step["id"]), ["first", "q__top", "q__c__one"]);
});

test("an include that cannot be put in is refused as an invalid graph that says why", () => {
  const saves: Record<string, Json> = { child: { nodes: [agent("one"), agent("two", { after: ["one"] })], concurrency: 2 } };
  const saved = (name: string): Json | undefined => saves[name];
  const why = (one: unknown, nodes: readonly Json[] = [agent("first")]): string => {
    const no = refused({ nodes, include: one }, saved);
    assert.equal(no.type, "graph_invalid");
    assert.equal(no.code, 2);
    const errors = no.more["errors"] as readonly { readonly node: string; readonly field: string; readonly msg: string }[];
    assert.equal(errors[0]?.field, "include");
    return errors[0]?.msg ?? "";
  };
  assert.match(why([{ as: "q", use: "nobody" }]), /unknown library entry 'nobody'/u);
  assert.match(why([{ as: "q", use: "child" }], [agent("q__one")]), /'q__one' is there already/u);
  assert.match(why([{ as: "q", use: "child" }, { as: "q", use: "child" }]), /two includes have this alias/u);
  assert.match(why([{ as: "q.r", use: "child" }]), /invalid alias/u);
  assert.match(why([{ as: "q", use: "child", with: {} }]), /and not with/u);
  assert.match(why([{ as: "q", use: "child", seeds: { K: "" } }]), /seeds is a map/u);
  assert.match(why([{ as: "q", use: "child", seeds: { K: "{x}" } }]), /seeds is a map/u);
  assert.match(why([]), /non-empty list/u);
  assert.match(why([1]), /each include is an object/u);
  assert.match(why([{ as: "q", use: 3 }]), /'use' names a graph/u);
  const exporting = (...exports: readonly unknown[]): string => why(exports.map((names, nth) => ({ as: `q${String(nth)}`, use: "child", exports: names })));
  assert.match(exporting(["one"]), /exports is a map/u);
  assert.match(exporting({ three: "x" }), /exports names 'three', and 'child' has no such step/u);
  assert.match(exporting({ one: "a.b" }), /the name "a\.b": letters/u);
  assert.match(exporting({ one: "x" }, { two: "x" }), /the name 'x' a second time/u);
  for (const taken of ["first", "q1", "q1__one"]) assert.match(exporting({ one: taken }, {}), new RegExp(`the name '${taken}', which a step or an include has already`, "u"));
  assert.match(why([{ as: "q", use: "child", exports: { one: "a" } }], [agent("a.b")]), /the name 'a', and this graph has a step 'a\.b'/u);
  // A graph that includes itself in a circle.
  const circle = refused({ nodes: [agent("x")], include: [{ as: "q", use: "child" }] }, (name) => (name === "child" ? { nodes: [agent("one")], include: [{ as: "b", use: "child" }] } : undefined), ["child"]);
  assert.match(circle.message, /circle/u);
  // One that its own seats would bring into the graph around it.
  assert.match(why([{ as: "q", use: "child", model_policy: "x" }]), /and not model_policy/u);
  const model = refused({ nodes: [agent("x")], include: [{ as: "q", use: "child" }] }, (name) => (name === "child" ? { nodes: [agent("one")], model_policy: "m" } : undefined));
  assert.match(model.message, /model_policy, which would not hold here/u);
});

test("a graph whose steps grow past a thousand with its includes is refused, and it says which include did it", () => {
  // g8 is 511 steps: one of its own and two of g7, at each level.
  const saves: Record<string, Json> = { g0: { nodes: [agent("x")] } };
  for (let i = 1; i <= 8; i += 1) {
    saves[`g${String(i)}`] = { nodes: [agent(`r${String(i)}`)], include: [{ as: "a", use: `g${String(i - 1)}` }, { as: "b", use: `g${String(i - 1)}` }] };
  }
  const saved = (name: string): Json | undefined => saves[name];
  const under = include({ nodes: [agent("z")], include: [{ as: "i0", use: "g8" }] }, saved);
  assert.equal((under["nodes"] as readonly Json[]).length, 1 + 511);
  const started = Date.now();
  const over = refused({ name: "p", nodes: [agent("z")], include: [{ as: "i0", use: "g8" }, { as: "i1", use: "g8" }] }, saved);
  assert.ok(Date.now() - started < 2000, "the refusal came late");
  assert.equal(over.type, "graph_invalid");
  assert.match(over.message, /'p' with 'g8' \(511 steps\) would have 1023 steps, and one graph may have at most 1000/u);
  const many = Array.from({ length: 1001 }, (_, i) => agent(`s${String(i)}`));
  const broad = refused({ name: "wide", nodes: many, include: [{ as: "i0", use: "g8" }] }, saved);
  assert.match(broad.message, /this graph 'wide' has 1001 steps, and one graph may have at most 1000/u);
});

test("on_exit and the patches of a step's `by` name exported steps as the graph around them does", () => {
  const saves: Record<string, Json> = {
    child: {
      nodes: [
        agent("one"),
        agent("two", { after: ["one"], by: { MODE: { a: { goal: "A.", after: ["one"] }, b: { when: "out.one.ok == true" } } } }),
      ],
    },
  };
  const graph = include(
    {
      nodes: [agent("first")],
      include: [{ as: "q", use: "child", exports: { two: "end" }, after: ["first"] }],
      result: "end",
      on_exit: "end",
    },
    (name) => saves[name],
  );
  const nodes = graph["nodes"] as readonly Json[];
  assert.equal(graph["on_exit"], "q__two");
  const patches = at(nodes, "q__two")["by"] as { MODE: { a: Json; b: Json } };
  assert.deepEqual(patches.MODE.a["after"], ["q__one"]);
  assert.equal(patches.MODE.b["when"], "out.q__one.ok == true");
  assert.equal(patches.MODE.a["id"], undefined);
});

test("a graph whose steps are all in its includes is one: it validates and it saves", async () => {
  const at = box({});
  const child = at.file("child.json", { name: "child", nodes: [agent("one")] });
  await at.ok("save", "child", child);
  const only = at.file("only.json", { name: "only", nodes: [], include: [{ as: "q", use: "child" }] });
  const seen = await at.weef("validate", only);
  assert.equal(seen.code, 0, seen.stderr + JSON.stringify(seen.out));
  const saved = await at.weef("save", "only", only);
  assert.equal(saved.code, 0, saved.stderr + JSON.stringify(saved.out));
  const emptyFile = at.file("empty.json", { name: "empty", nodes: [] });
  const none = await at.weef("validate", emptyFile);
  assert.equal(none.code, 2, JSON.stringify(none.out));
});

test("a graph around an include names an exported step in on_exit and in a `by` patch, as the door sees it", async () => {
  const at = box({});
  const child = at.file("child.json", {
    name: "child",
    params: { MODE: { kind: "tune", domain: ["a", "b"], default: "a" } },
    nodes: [
      agent("one"),
      agent("two", { after: ["one"], by: { MODE: { a: { after: ["one"] }, b: { goal: "B." } } } }),
    ],
  });
  await at.ok("save", "child", child, "--params", JSON.stringify({ MODE: { kind: "tune", domain: ["a", "b"], default: "a" } }));
  const parent = at.file("parent.json", {
    name: "parent",
    params: { MODE: { kind: "tune", domain: ["a", "b"], default: "a" } },
    on_exit: "cleanup",
    nodes: [agent("first")],
    include: [{ as: "q", use: "child", exports: { two: "cleanup" }, after: ["first"] }],
  });
  const seen = await at.weef("validate", parent);
  assert.equal(seen.code, 0, seen.stderr + JSON.stringify(seen.out));
});

test("a step id that the alias makes longer than 64 characters is refused, and the alias is named", () => {
  const id = "a".repeat(62);
  const saves: Record<string, Json> = { child: { nodes: [agent(id)] } };
  const saved = (name: string): Json | undefined => saves[name];
  const short = refused({ nodes: [agent("z")], include: [{ as: "q", use: "child" }] }, saved);
  assert.equal(short.type, "graph_invalid");
  assert.match(short.message, new RegExp(`'${id}' of 'child' becomes 'q__${id}' under the alias: 65 characters`, "u"));
  assert.match(short.message, /at most 64/u);
  assert.match(short.message, /shorter alias/u);
  const fits = include({ nodes: [agent("z")], include: [{ as: "q", use: "child" }] }, () => ({ nodes: [agent("a".repeat(61))] }));
  assert.equal(((fits["nodes"] as readonly Json[])[1] ?? {})["id"], `q__${"a".repeat(61)}`);
});

test("a graph with no include is itself, whatever is saved", () => {
  const graph = { nodes: [agent("a")] };
  assert.deepEqual(withIncludes(graph, () => undefined), Result.succeed({ graph, names: [], notes: [], inner: [] }));
});

test("every reference of a graph with includes made over generated ones names a step there, or one that was not there", () => {
  let checked = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const { graph, saves } = seeded(seed);
    const done = withIncludes(graph, (name) => saves[name]);
    assert.ok(Result.isSuccess(done), `seed ${String(seed)}: ${Result.isFailure(done) ? done.failure.message : ""}`);
    const nodes = done.success.graph["nodes"] as readonly Json[];
    const there = new Set<unknown>(nodes.map((step) => step["id"]));
    const before = new Set<unknown>((graph["nodes"] as readonly Json[] ?? []).map((step) => step["id"]));
    for (const ref of referencesOf(done.success.graph)) {
      assert.ok(there.has(ref), `seed ${String(seed)}: '${ref}' names no step that is there`);
      assert.ok(!before.has(ref) || ref === "first" || ref === "last", `seed ${String(seed)}: '${ref}' is a step of the graph around it under a name its steps do not have`);
    }
    checked += 1;
  }
  assert.equal(checked, 200);
});

test("a saved graph that includes another is read from the library, and a broken one says it cannot be used", async () => {
  process.env["WEEF_HOME"] = mkdtempSync(join(tmpdir(), "weef-include-"));
  await Effect.runPromise(keep("child", { graph: { nodes: [agent("one", { goal: "Report one {run.K}." })] }, meta: {} }, {}));
  const source = await Effect.runPromise(savedGraph("child"));
  assert.deepEqual(source.includes, []);
  assert.deepEqual((source.graph as Json)["nodes"], [agent("one", { goal: "Report one {run.K}." })]);
  const whole_ = await Effect.runPromise(whole({ nodes: [agent("first")], include: [{ as: "q", use: "child", seeds: { K: "seeded" } }] }));
  assert.deepEqual(whole_.names, ["child"]);
  const broken = await Effect.runPromise(Effect.result(whole({ nodes: [agent("first")], include: [{ as: "q", use: "nobody" }] })));
  assert.ok(Result.isFailure(broken));
  assert.match(broken.failure.message, /unknown library entry 'nobody'/u);
  await Effect.runPromise(keep("round", { graph: { nodes: [agent("x")] }, meta: {} }, {}));
  await Effect.runPromise(keep("about", { graph: { nodes: [agent("y")], include: [{ as: "r", use: "round" }] }, meta: {} }, {}));
  const closing = await Effect.runPromise(Effect.result(whole({ nodes: [agent("x")], include: [{ as: "a", use: "about" }] }, "round")));
  assert.ok(Result.isFailure(closing));
  assert.match(closing.failure.message, /circle: round -> about -> round/u);
  const self = await Effect.runPromise(Effect.result(whole({ nodes: [agent("x")], include: [{ as: "c", use: "child" }] }, "child")));
  assert.ok(Result.isFailure(self));
  assert.match(self.failure.message, /circle: child -> child/u);
});

test("a name that only an include has is refused as before, and the refusal says where that step is and what it is called here", async () => {
  const at = box({});
  const part = at.file("part.json", { name: "part", nodes: [agent("one"), agent("two", { after: ["one"] })] });
  await at.ok("save", "part", part);
  const late = { as: "late", use: "part", exports: { two: "answer" } };
  const says = "'two' is a step of the include 'late': outside of it, it is 'late__two' or 'answer'";
  const no = async (graph: object): Promise<{ readonly error: string; readonly rows: string }> => {
    const { code, out } = await at.weef("validate", at.file("graph.json", { name: "g", ...graph }));
    assert.equal(code, 2, JSON.stringify(out));
    const { error, errors } = out["refused"] as { readonly error: string; readonly errors: unknown };
    return { error, rows: JSON.stringify(errors) };
  };
  const last = (more: object): object => ({ include: [late], nodes: [agent("last", more)] });
  for (const [place, graph] of Object.entries({
    after: last({ after: ["two"] }),
    inputs: last({ after: ["late__two"], inputs: ["two.ok"] }),
    when: last({ after: ["late__two"], when: "out.two.ok == true" }),
    items_from: last({ after: ["late__two"], fanout: { items_from: "two.list", goal: "Do {item}." } }),
    requires: last({ after: ["late__two"], requires: { two: ["ok"] } }),
    keys: { include: [late], nodes: [{ id: "last", type: "join", after: ["late__two"], keys: { x: "two.ok" } }] },
    rework: last({ after: ["late__two"], rework: { to: "two", max_iters: 1 } }),
    result: { include: [late], nodes: [agent("last")], result: "two" },
    on_exit: { include: [late], nodes: [agent("last")], on_exit: "two" },
    // The second of two steps with one id, and a patch that the values choose.
    twice: { include: [late], nodes: [agent("last"), agent("last", { after: ["two"] })] },
    by: { include: [late], params: { MODE: { kind: "tune", domain: ["a", "b"], default: "a" } }, nodes: [agent("last", { goal: "{run.MODE}", by: { MODE: { a: { after: ["two"] } } } })] },
  })) {
    const { error, rows } = await no(graph);
    assert.ok(error.endsWith(`. ${says}`), `${place}: ${error}`);
    assert.ok(!rows.includes("is a step of the include"), `${place}: the rows of core have other words: ${rows}`);
  }
  // Two includes have it, and neither exports it.
  const both = await no({ include: [{ as: "p", use: "part" }, { as: "q", use: "part" }], nodes: [agent("last", { after: ["two"] })] });
  assert.ok(both.error.endsWith(". 'two' is a step of the include 'p': outside of it, it is 'p__two'. 'two' is a step of the include 'q': outside of it, it is 'q__two'"), both.error);
  // A step of an include in the include is one of that by its name there.
  await at.ok("save", "outer", at.file("outer.json", { name: "outer", include: [{ as: "in", use: "part" }], nodes: [agent("own")] }));
  const deep = await no({ include: [{ as: "o", use: "outer" }], nodes: [agent("last", { after: ["in__two"] })] });
  assert.ok(deep.error.endsWith(". 'in__two' is a step of the include 'o': outside of it, it is 'o__in__two'"), deep.error);
  // Nothing is said of a name that no include has, of a step of the graph itself, or in a text.
  for (const graph of [last({ after: ["nobody"] }), { include: [late], nodes: [agent("two", { after: ["nobody"] }), agent("last", { after: ["two"] })] }, last({ after: ["late__two"], when: "out.late__two.ok == 'out.two'", timout: 5 })]) {
    const { error } = await no(graph);
    assert.ok(!error.includes("is a step of the include"), error);
  }
});

test("an amendment whose name only an include has is told the same, also when its values choose the patch that has it", async () => {
  const at = box({ "*": { holds: true } });
  await at.ok("save", "part", at.file("part.json", { name: "part", nodes: [agent("one"), agent("two", { after: ["one"] })] }));
  const run = await at.start([agent("first")]);
  const params = { MODE: { kind: "tune", domain: ["a", "b"], default: "a" } };
  for (const [place, more] of Object.entries({ after: { after: ["two"] }, by: { goal: "{run.MODE}", by: { MODE: { a: { after: ["two"] } } } } })) {
    const next = at.file("next.json", { name: "g", params, include: [{ as: "late", use: "part" }], nodes: [agent("first", { goal: "{run.MODE}" }), agent("last", more)] });
    const { code, out } = await at.weef("diff", run, "--graph", next);
    assert.equal(code, 2, JSON.stringify(out));
    assert.match((out["refused"] as { readonly error: string }).error, /'two' is a step of the include 'late': outside of it, it is 'late__two'$/u, place);
  }
});
