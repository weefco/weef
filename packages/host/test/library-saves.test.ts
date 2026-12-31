import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box } from "./support/box.ts";

test("saves of one name that run at once keep what each of them wrote", async () => {
  const at = box();
  const base = at.file("base.json", { name: "g", nodes: [agent("a")] });
  const big = at.file("big.json", { name: "g", nodes: [{ id: "a", type: "agent", goal: `big ${"x".repeat(900_000)}` }] });
  await at.ok("save", "race", base, "--description", "base", "--tags", "base", "--by", "base", "--source", "basesrc");
  const start = readFileSync(join(at.home, "library", "race.json"), "utf8");
  let lost: Record<string, unknown> = {};
  for (let trial = 0; trial < 8 && Object.keys(lost).length === 0; trial += 1) {
    writeFileSync(join(at.home, "library", "race.json"), start);
    const done = await Promise.all([
      at.weef("save", "race", big, "--description", "fromA"), at.weef("save", "race", big, "--tags", "fromB"),
      at.weef("save", "race", big, "--by", "carol"), at.weef("save", "race", big, "--source", "srcD"),
    ]);
    assert.deepEqual(done.map(({ code }) => code), [0, 0, 0, 0]);
    const onDisk = JSON.parse(readFileSync(join(at.home, "library", "race.json"), "utf8")) as { readonly meta: { readonly description: string; readonly tags: readonly string[] }; readonly graph: { readonly provenance: { readonly owner: string; readonly source: string } } };
    const got = { description: onDisk.meta.description, tags: onDisk.meta.tags.join(","), owner: onDisk.graph.provenance.owner, source: onDisk.graph.provenance.source };
    const want = { description: "fromA", tags: "fromb", owner: "carol", source: "srcD" };
    if (Object.keys(want).some((field) => got[field as keyof typeof want] !== want[field as keyof typeof want])) lost = { got, want };
  }
  assert.deepEqual(lost, {});
});

test("`library --tags` finds a saved graph by a tag typed in capitals, as `save --tags` stored it", async () => {
  const at = box();
  const saved = await at.ok("save", "tagged", at.graph([agent("a")]), "--tags", "Starter,Domain:News");
  assert.equal(saved.saved, "tagged");
  const upper = await at.ok("library", "--tags", "Starter");
  const lower = await at.ok("library", "--tags", "starter");
  assert.deepEqual(upper.library.map(({ name }: { name: string }) => name), ["tagged"]);
  assert.deepEqual(lower.library.map(({ name }: { name: string }) => name), ["tagged"]);
});

test("a default given with `save --params` is named an example, and the refusal of its launch says so", async () => {
  const at = box();
  await at.ok("save", "report", at.graph([agent("a", { goal: "Report on {run.TOPIC}, tone {run.TONE}." })]),
    "--params", '{"TOPIC":{"desc":"What on."},"TONE":{"default":"dry","desc":"How."}}');
  const card = await at.ok("library", "report");
  assert.deepEqual(card.params, { TOPIC: { required: true, desc: "What on." }, TONE: { required: true, example: "dry", desc: "How." } });
  const refused = await at.weef("validate", "--from", "report", "--values", '{"TOPIC":"rain"}');
  assert.equal(refused.code, 2);
  assert.match(refused.out.refused.error, /TONE/u);
  const typed = await at.ok("save", "typed", at.graph([agent("a", { goal: "Use {run.TOPIC}, {run.TONE}." })], { params: { TOPIC: { kind: "pin" }, TONE: { kind: "tune", domain: ["dry", "wet"], default: "dry" } } }));
  assert.deepEqual(typed.saved, "typed");
  const typedCard = await at.ok("library", "typed");
  assert.deepEqual(typedCard.params.TONE, { required: false, domain: ["dry", "wet"], default: "dry" });
});

test("a graph with a choice from a list is saved, checked and validated as launchers, and it launches", async () => {
  const at = box();
  const list = at.file("t.json", { name: "t", params: { SIZE: { kind: "tune", desc: "How big.", domain: ["small", "big"] } }, nodes: [{ id: "a", type: "agent", goal: "Do it {run.SIZE}.", retry: { transient: 0, bounded: 0 } }] });
  const saved = await at.ok("save", "tuned", list);
  assert.equal(saved.warnings, undefined);
  const check = await at.ok("library", "tuned", "--check");
  assert.deepEqual(check.check, { ok: true });
  const validated = await at.ok("validate", list);
  assert.equal(validated.ok, true);
  const run = await at.ok("run", "--from", "tuned", "--values", '{"SIZE":"small"}');
  await at.ok("wait", run.run);
});

test("a choice that gates nodes is saved, checked and validated with the choice the graph keeps, and it launches", async () => {
  const at = box();
  const gated = at.file("gated.json", { name: "g", params: { MODE: { kind: "tune", domain: ["slow", "fast"] } }, nodes: [{ id: "a", type: "agent", goal: "Go {run.MODE}.", where: { param: "MODE", in: ["fast"] } }] });
  const saved = await at.ok("save", "gated", gated);
  assert.equal(saved.warnings, undefined);
  const check = await at.ok("library", "gated", "--check");
  assert.deepEqual(check.check, { ok: true });
  const validated = await at.ok("validate", gated);
  assert.equal(validated.ok, true);
  const run = await at.ok("run", "--from", "gated", "--values", '{"MODE":"fast"}');
  await at.ok("wait", run.run);
});

test("a launch does not take the example a saver gave a value for, and the refusal names it", async () => {
  const at = box();
  await at.ok("save", "report", at.graph([agent("a", { goal: "Report on {run.TOPIC}, tone {run.TONE}." })]),
    "--params", '{"TOPIC":{"desc":"What on."},"TONE":{"default":"dry"}}');
  const card = await at.ok("library", "report");
  assert.deepEqual(card.launch, { from: "report", values: { TOPIC: "", TONE: "" } });
  const refused = await at.weef("run", "--from", "report");
  assert.equal(refused.code, 2);
  assert.match(refused.out.refused.error, /TONE, TOPIC/u);
});

test("save warns of no missing value and of no unused param when an included graph uses it", async () => {
  const at = box();
  await at.ok("save", "child", at.file("child.json", { name: "child", nodes: [{ id: "a", type: "agent", goal: "Topic {run.TOPIC}.", retry: { transient: 0, bounded: 0 } }] }));
  const saved = await at.ok("save", "parent", at.file("parent.json", { name: "parent", nodes: [{ id: "first", type: "agent", goal: "Do first.", retry: { transient: 0, bounded: 0 } }], include: [{ as: "q", use: "child", after: ["first"] }] }),
    "--params", '{"TOPIC":{"desc":"What on."}}');
  assert.equal(saved.warnings, undefined);
  const checked = await at.ok("library", "parent", "--check");
  assert.deepEqual(checked.check, { ok: true });
});

test("saving again without `--source` keeps the source it had", async () => {
  const at = box();
  await at.ok("save", "thing", at.graph([agent("a")]), "--description", "d1", "--tags", "t1", "--by", "crew", "--source", "graphs/thing.json");
  await at.ok("save", "thing", at.graph([agent("a")]), "--description", "d2");
  const card = await at.ok("library", "thing");
  assert.deepEqual([card.description, card.tags, card.source, card.owner], ["d2", ["t1"], "graphs/thing.json", "crew"]);
});

test("a file in the library folder with a capital in its name says that a library name has small letters only", async () => {
  const at = box();
  await at.ok("save", "good", at.graph([agent("a")]));
  mkdirSync(join(at.home, "library"), { recursive: true });
  writeFileSync(join(at.home, "library", "MyGraph.json"), readFileSync(join(at.home, "library", "good.json"), "utf8"));
  const listed = await at.ok("library");
  assert.deepEqual(listed.library.map(({ name }: { name: string }) => name), ["good"]);
  assert.equal(listed.broken.length, 1);
  assert.equal(listed.broken[0].name, "MyGraph");
  assert.match(listed.broken[0].why, /small letters only/u);
  const refused = await at.weef("library", "MyGraph");
  // A disk that takes no notice of case has the file under the name in small letters too, and shows it.
  if (existsSync(join(at.home, "library", "mygraph.json"))) return void assert.equal(refused.code, 0);
  assert.equal(refused.code, 2);
  assert.equal(refused.out.refused.errorType, "library_name");
  assert.match(refused.out.refused.error, /small letters only/u);
});
