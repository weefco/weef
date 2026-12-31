import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { bound, keysOf, paramsOf, valuesIn } from "../src/values.ts";
import { cardOf, everySaved, inEntry, keep, nameOf, savedGraph, tagsOf, whole, type Entry, type Source } from "../src/library.ts";
import { patched } from "../src/patch.ts";
import { Refused } from "../src/refused.ts";
import type { Json } from "../src/json.ts";

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "weef-library-"));
  process.env["WEEF_HOME"] = dir;
  return dir;
};

const ran = <A>(effect: Effect.Effect<A, Refused>): Promise<Result.Result<A, Refused>> => Effect.runPromise(Effect.result(effect));

async function ok<A>(effect: Effect.Effect<A, Refused>): Promise<A> {
  const done = await ran(effect);
  assert.ok(Result.isSuccess(done), JSON.stringify(Result.isFailure(done) ? done.failure.message : ""));
  return done.success;
}

async function no(effect: Effect.Effect<unknown, Refused>): Promise<Refused> {
  const done = await ran(effect);
  assert.ok(Result.isFailure(done), "it was taken");
  return done.failure;
}

const agent = (id: string, more: Json = {}): Json => ({ id, type: "agent", goal: "Do it.", ...more });
const plain = (): Json => ({ nodes: [agent("a"), agent("b", { after: ["a"] })] });
const entry = (graph: Json = plain(), meta: Json = {}): Entry => ({ graph, meta });

test("a name is the library's own: trimmed, small letters, and at most 64 of them", () => {
  const named = nameOf(" Plain ");
  assert.ok(Result.isSuccess(named));
  assert.equal(named.success, "plain");
  for (const bad of ["", " ", "../up", "a/b", "general/", ".hidden", "a b", "a".repeat(65)]) {
    const done = nameOf(bad);
    assert.ok(Result.isFailure(done), bad);
    assert.equal(done.failure.type, "library_name", bad);
    assert.equal(done.failure.code, 2, bad);
  }
});

test("a file holds a graph or {meta, graph}, and anything else says why it is none", () => {
  assert.deepEqual(inEntry({ nodes: [agent("a")] }), { graph: { nodes: [agent("a")] }, meta: {} });
  assert.deepEqual(inEntry({ graph: { nodes: [agent("a")] }, meta: { tags: ["x"] } }), { graph: { nodes: [agent("a")] }, meta: { tags: ["x"] } });
  assert.ok("broken" in (inEntry([]) as object));
  assert.ok("broken" in (inEntry("a") as object));
  assert.deepEqual(inEntry({ nodes: [] }), { broken: "it has no list of steps" });
  assert.deepEqual(inEntry({ graph: { nodes: [agent("a")] }, nodes: [agent("a")] }), { broken: "it is a graph and holds another" });
  assert.deepEqual(inEntry({ graph: { nodes: [1] } }), { broken: "it has no list of steps" });
});

test("a graph is saved under its name, read back with what was said of it, and said again without losing it", async () => {
  const home = tempHome();
  await ok(keep("plain", entry(), { description: "Two steps.", tags: ["starter", "domain:news"], owner: "crew", source: "graphs/plain.json" }));
  const saved = await ok(savedGraph(" Plain "));
  assert.equal(saved.from, "plain");
  assert.deepEqual(saved.meta, { description: "Two steps.", tags: ["starter", "domain:news"] });
  assert.deepEqual(saved.includes, []);
  assert.deepEqual(saved.notes, []);
  const onDisk = JSON.parse(readFileSync(join(home, "library", "plain.json"), "utf8")) as { graph: Json; meta: Json };
  assert.deepEqual(onDisk.meta, { description: "Two steps.", tags: ["starter", "domain:news"] });
  assert.equal(onDisk.graph["name"], "plain");
  assert.deepEqual(onDisk.graph["provenance"], { owner: "crew", source: "graphs/plain.json", saved_at: (onDisk.graph["provenance"] as Json)["saved_at"] });

  // Saved again without a word on what it is, it stays described, and the owner stays whose it was.
  await ok(keep("plain", entry(), {}));
  const again = await ok(savedGraph("plain"));
  assert.deepEqual(again.meta, { description: "Two steps.", tags: ["starter", "domain:news"] });
  assert.equal((again.graph as Json)["provenance"] && ((again.graph as Json)["provenance"] as Json)["owner"], "crew");

  // A graph that describes itself is not described by what was said of the one before.
  await ok(keep("plain", entry({ ...plain(), description: "By itself." }), { description: undefined, tags: undefined, params: undefined, owner: undefined, source: undefined }));
  assert.equal(((await ok(savedGraph("plain"))).graph as Json)["description"], "By itself.");
});

test("an agent of a run may not save into the library", async () => {
  const home = tempHome();
  process.env["WEEF_RUN"] = "/runs/20260101-000000-run-000000";
  try {
    const refused = await no(keep("plain", entry(), {}));
    assert.equal(refused.type, "lane_shelf_write");
    assert.equal(refused.code, 2);
  } finally {
    delete process.env["WEEF_RUN"];
  }
  await ok(keep("plain", entry(), {}));
  assert.ok(readFileSync(join(home, "library", "plain.json"), "utf8").includes("\"nodes\""));
});

test("what is said of a graph must be what it claims, or nothing is written", async () => {
  tempHome();
  const wrong: readonly (readonly [Parameters<typeof keep>[2], string])[] = [
    [{ description: "", owner: undefined, source: undefined, tags: undefined, params: undefined }, "description"],
    [{ description: "d".repeat(201), owner: undefined, source: undefined, tags: undefined, params: undefined }, "description"],
    [{ description: undefined, owner: " ", source: undefined, tags: undefined, params: undefined }, "owner"],
    [{ description: undefined, owner: undefined, source: "s".repeat(513), tags: undefined, params: undefined }, "source"],
    [{ description: undefined, owner: undefined, source: undefined, tags: undefined, params: [1] }, "params"],
    [{ description: undefined, owner: undefined, source: undefined, tags: undefined, params: { "1x": {} } }, "params"],
    [{ description: undefined, owner: undefined, source: undefined, tags: undefined, params: { A: "b" } }, "params"],
  ];
  for (const [said, what] of wrong) {
    const refused = await no(keep("plain", entry(), said));
    assert.match(refused.message, new RegExp(what === "params" ? "params" : what, "u"));
  }
  await assert.rejects(ran(savedGraph("plain")).then((done) => {
    assert.ok(Result.isFailure(done));
    throw done.failure;
  }));
});

test("a file in the library that is no graph is named with its reason, and is neither read nor written over", async () => {
  const home = tempHome();
  await ok(keep("good", entry(), {}));
  mkdirSync(join(home, "library"), { recursive: true });
  const bad: Readonly<Record<string, string>> = { torn: "{", list: "[]", empty: '{"nodes":[]}', both: '{"graph":{"nodes":[{"id":"a"}]},"nodes":[{"id":"a"}]}', Loud: '{"nodes":[{"id":"a"}]}' };
  for (const [name, text] of Object.entries(bad)) writeFileSync(join(home, "library", `${name}.json`), text);
  const { saved, broken } = await ok(everySaved);
  assert.deepEqual(saved.map((one) => one.from), ["good"]);
  assert.deepEqual(broken.map((one) => one.name), ["Loud", "both", "empty", "list", "torn"]);
  assert.equal((await no(savedGraph("torn"))).type, "library_not_found");
  assert.equal((await no(keep("torn", entry(), {}))).message.includes("repair or remove"), true);
  assert.equal(readFileSync(join(home, "library", "torn.json"), "utf8"), "{");
});

test("a name in a shelf is a library name, is read from the shelf, and nobody saves into it", async () => {
  const home = tempHome();
  const shelf = mkdtempSync(join(tmpdir(), "weef-shelf-"));
  process.env["WEEF_SHELF"] = shelf;
  try {
    writeFileSync(join(shelf, "blind-council.json"), JSON.stringify({ meta: { tags: ["starter"] }, graph: { name: "blind-council", nodes: [agent("a")] } }));
    const named = nameOf(" general/blind-council ");
    assert.ok(Result.isSuccess(named));
    assert.equal(named.success, "general/blind-council");
    for (const bad of ["general/", "general/../plain", "general/A b", "general/a".repeat(2)]) {
      const done = nameOf(bad);
      assert.ok(Result.isFailure(done), bad);
      assert.equal(done.failure.type, "library_name", bad);
    }
    const graph = await ok(savedGraph("general/blind-council"));
    assert.equal(graph.from, "general/blind-council");
    assert.deepEqual(graph.meta, { tags: ["starter"] });
    assert.equal(((graph.graph as Json)["nodes"] as readonly Json[]).length, 1);
    // The user's library holds what the user saved and none of the shelf.
    await ok(keep("plain", entry(), {}));
    assert.deepEqual((await ok(everySaved)).saved.map((one) => one.from), ["plain"]);
    // A shelf is only read.
    const refused = await no(keep("general/blind-council", entry(), {}));
    assert.equal(refused.type, "library_name");
    assert.equal(refused.code, 2);
    assert.equal(refused.message.includes("general"), true);
    // A shelf graph is named wherever a saved graph is: in an include too.
    const parent: Json = { nodes: [agent("first")], include: [{ as: "q", use: "general/blind-council", after: ["first"] }] };
    const made = await ok(whole(parent));
    assert.deepEqual(made.names, ["general/blind-council"]);
    assert.deepEqual(((made.graph["nodes"] as readonly Json[]).map((step) => step["id"])), ["first", "q__a"]);
    // A folder that is not there is an empty shelf.
    process.env["WEEF_SHELF"] = join(home, "no-such-shelf");
    assert.equal((await no(savedGraph("general/blind-council"))).type, "library_not_found");
  } finally {
    delete process.env["WEEF_SHELF"];
  }
});

test("a name that is not in the library says which are closest, and a graph that cannot be used says where it is", async () => {
  const home = tempHome();
  await ok(keep("plain", entry(), {}));
  const missed = await no(savedGraph("plian"));
  assert.equal(missed.type, "library_not_found");
  assert.deepEqual(missed.more["closest"], []);
  assert.deepEqual((await no(savedGraph("pla"))).more["closest"], ["plain"]);
  assert.match(missed.message, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  writeFileSync(join(home, "library", "torn.json"), "{");
  assert.match((await no(savedGraph("torn"))).message, /cannot be used/u);
});

test("a saved graph is described by its steps, its tags and the values a launch gives it", async () => {
  tempHome();
  const graph: Json = {
    nodes: [
      agent("a", { goal: "Report on {run.TOPIC}." }),
      { id: "g", type: "gate", after: ["a"], question: "Go on?", options: ["yes", "no"] },
      { id: "f", type: "agent", after: ["a"], fanout: { items: ["x"], goal: "Do {item}." } },
    ],
    provenance: { owner: "crew", source: "graphs/report.json" },
  };
  await ok(keep("report", entry(graph, { tags: ["starter", "domain:news", "Bad Tag"] }), { params: { TOPIC: { desc: "What on." } }, description: undefined, tags: undefined, owner: "crew", source: "graphs/report.json" }));
  const source: Source = await ok(savedGraph("report"));
  assert.deepEqual(cardOf(source), {
    name: "report", tags: ["starter", "domain:news"], owner: "crew", source: "graphs/report.json",
    nodes: 3, gates: 1, fanouts: 1, params: { TOPIC: { required: true, desc: "What on." } },
  } as never);
});

test("tags are small words or a facet with a value, at most ten", () => {
  assert.deepEqual(tagsOf(" Starter, domain:news "), Result.succeed(["starter", "domain:news"]));
  for (const bad of ["", "a b", "colour:red", "domain:", Array.from({ length: 11 }, (_, n) => `t${String(n)}`).join(",")]) {
    assert.ok(Result.isFailure(tagsOf(bad)), bad);
  }
});

test("the keys of a graph are those its texts take, and a launch has to give them unless the graph has its own", () => {
  const graph: Json = {
    nodes: [
      { id: "wt", type: "gate", wait: { until_argv: ["/usr/bin/test", "{run.A}", "=", "x"] } },
      { id: "ec", type: "echo", output: "Report {run.B}" },
      agent("aa", { goal: "Report on {run.A}.", options: ["yes, to {run.B}"] }),
    ],
    defaults: { context: "{run.C}" },
  };
  assert.deepEqual(keysOf(graph), ["A", "B", "C"]);

  const contract: Json = { nodes: [agent("aa", { goal: "Report on {run.TOPIC}, {run.TONE}." })], run_context: { required: ["TOPIC"], defaults: { TONE: "dry" } } };
  assert.deepEqual(paramsOf(contract, undefined), { TONE: { required: false, default: "dry" }, TOPIC: { required: true } });
  assert.deepEqual(valuesIn(contract, { TOPIC: "rain" }), { TONE: "dry", TOPIC: "rain" });

  const typed: Json = { nodes: [agent("aa", { goal: "Report on {run.TOPIC}, {run.TONE}." })], params: { TOPIC: { kind: "pin", desc: "What on." }, TONE: { kind: "tune", default: "dry", desc: "How." } } };
  assert.deepEqual(paramsOf(typed, undefined), { TONE: { required: false, desc: "How.", default: "dry" }, TOPIC: { required: true, desc: "What on." } });

  const missing = bound(graph, { A: "x" });
  assert.ok(Result.isFailure(missing));
  assert.equal(missing.failure.type, "missing_run_context_keys");
  assert.deepEqual(missing.failure.more["errors"], [{ node: null, field: "B", msg: "{run.B} has no value" }, { node: null, field: "C", msg: "{run.C} has no value" }]);

  const filled = bound(graph, { A: "x", B: "bee", C: "sea" });
  assert.ok(Result.isSuccess(filled));
  const nodes = filled.success.graph["nodes"] as readonly Json[];
  assert.deepEqual(nodes[0], { id: "wt", type: "gate", wait: { until_argv: ["/usr/bin/test", "x", "=", "x"] } });
  assert.equal(nodes[1]?.["output"], "Report bee");
  assert.deepEqual(nodes[2]?.["options"], ["yes, to bee"]);
  // A text is a word to the first agents, and the contract of the graph is met as it stands.
  const asText = bound(contract, "Please hurry.");
  assert.ok(Result.isSuccess(asText));
  assert.equal(asText.success.context, "Please hurry.");
  const bare = bound(contract, { TOPIC: "rain" });
  assert.ok(Result.isSuccess(bare));
  assert.equal(bare.success.context && (bare.success.context as Json)["TONE"], "dry");
});

test("a patch changes fields of steps that are there, and removes those that are null", async () => {
  const run = { launch: { graph: { name: "g", nodes: [agent("a", { goal: "One.", max_turns: 3 }), agent("b", { after: ["a"] })] } } } as never;
  const changed = patched(run, { nodes: { a: { goal: "Two.", max_turns: null } }, name: "h" });
  assert.ok(Result.isSuccess(changed));
  assert.equal(changed.success["name"], "h");
  const nodes = changed.success["nodes"] as readonly Json[];
  assert.deepEqual(nodes[0], { id: "a", type: "agent", goal: "Two." });
  assert.deepEqual(nodes[1], { id: "b", type: "agent", goal: "Do it.", after: ["a"] });
  assert.ok(Result.isFailure(patched(run, [])));
  assert.ok(Result.isFailure(patched(run, { other: 1 })));
  assert.ok(Result.isFailure(patched(run, { nodes: {} })));
  const noStep = patched(run, { nodes: { zzz: {} } });
  assert.ok(Result.isFailure(noStep));
  assert.match(noStep.failure.message, /no step zzz/u);
  assert.ok(Result.isFailure(patched(run, { nodes: { a: { id: "c" } } })));
  assert.ok(Result.isFailure(patched(run, { nodes: { a: {} } })));
});

test("no graph that ships leans on a variable: a harness may run the shell of its agents where none of theirs is set", () => {
  const shelf = join(import.meta.dirname, "../library/general");
  const names = readdirSync(shelf).filter((name) => name.endsWith(".json"));
  assert.ok(names.length > 10);
  for (const name of names) {
    const { graph } = inEntry(JSON.parse(readFileSync(join(shelf, name), "utf8"))) as Entry;
    assert.doesNotMatch(JSON.stringify(graph["nodes"]), /\$\{?[A-Z]|environ|HERMES/u, name);
  }
});
