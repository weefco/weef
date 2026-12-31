import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { agent, box, until } from "./support/box.ts";

test("an amendment keeps the name and the width the run was started with", async () => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "a" }, "*": { says: { ok: true } } });
  const nodes = [agent("a"), agent("b")];
  const file = at.graph(nodes);
  const run = await at.start(nodes, "--concurrency", "1", "--name", "Custom");
  await until(at.calls, (all) => all.length === 1);
  const before = await at.ok("status", run);
  assert.deepEqual([before.name, before.steps.a.state, before.steps.b.state], ["Custom", "running", "pending"]);
  assert.equal((await at.ok("diff", run, "--graph", file)).again.length, 0);
  assert.equal((await at.ok("amend", run, "--graph", file)).again.length, 0);
  await new Promise((done) => setTimeout(done, 300));
  const after = await at.ok("status", run);
  assert.deepEqual([after.name, at.calls().map(({ key }) => key), after.steps.b.state], ["Custom", ["a#0"], "pending"]);
  writeFileSync(join(at.home, "a.go"), "");
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("an amendment refuses a step that the harness would refuse at the door, before it starts it", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { talker: { module: join(import.meta.dirname, "support/talker-adapter.ts") } } });
  const repo = join(at.home, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "dirty"), "");
  const first = at.file("first.json", { name: "box", nodes: [agent("a")] });
  const { run } = await at.ok("run", first);
  assert.equal((await at.ok("wait", run)).status, "done");
  const next = at.file("next.json", { name: "box", nodes: [agent("a"), agent("n", { after: ["a"], repo })] });
  const fresh = await at.weef("run", next);
  assert.deepEqual([fresh.code, fresh.out.refused.errorType, at.runs().length], [2, "harness_cannot", 1], "a fresh run is refused at the door and writes nothing");
  assert.deepEqual((await at.ok("diff", run, "--graph", next)).again, []);
  const amend = await at.weef("amend", run, "--graph", next);
  assert.deepEqual([amend.code, amend.out.refused?.errorType, at.calls().some(({ key }) => key.startsWith("n#"))], [2, "harness_cannot", false]);
});

test("an amendment keeps the text that the run was started with, for a step that starts over", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const nodes = [agent("a"), agent("b", { after: ["a"] })];
  const file = at.graph(nodes);
  const run = await at.start(nodes, "--values", '"Remember the milk"');
  await at.ok("wait", run);
  assert.match(at.calls()[0]?.prompt ?? "", /Remember the milk/u);
  const diff = await at.ok("diff", run, "--graph", file);
  assert.deepEqual([diff.again, diff.discarded], [[], []], "the graph the run has, as it was started, is the graph it holds");
  assert.equal((await at.ok("amend", run, "--graph", file)).again.length, 0);
  assert.deepEqual((await at.ok("diff", run, "--patch", at.file("patch.json", { nodes: { b: { goal: "Do b again." } } }))).again, ["b"], "a patched graph has the text already");
  const next = at.file("next.json", { name: "box", nodes: [agent("a", { goal: "Do a again." }), agent("b", { after: ["a"] })] });
  const amend = await at.ok("amend", run, "--graph", next, "--accept", "*");
  assert.deepEqual([...amend.again].sort(), ["a", "b"]);
  assert.equal((await at.ok("wait", run)).status, "done");
  const again = at.calls().find(({ key }) => key.startsWith("a#") && key !== "a#0");
  assert.match(again?.prompt ?? "", /Remember the milk/u);
});

test("a context that an amendment takes away is gone, and one from the defaults stands once", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const graph = (name: string, a: object) => at.file(name, { name: "box", defaults: { context: "Common ground." }, nodes: [agent("a", a), agent("b")] });
  const { run } = await at.ok("run", graph("first.json", { context: "Only for a." }));
  await at.ok("wait", run);
  const amend = await at.ok("amend", run, "--graph", graph("next.json", {}), "--accept", "*");
  assert.deepEqual(amend.again, ["a"]);
  await at.ok("wait", run);
  const again = at.calls().findLast(({ key }) => key.startsWith("a#"))?.prompt ?? "";
  assert.deepEqual([again.includes("Only for a."), again.split("Common ground.").length - 1], [false, 1]);
});

test("a graph saved from a run that had a text seed is given it once when it starts a step over", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const nodes = [agent("a"), agent("b", { after: ["a"] })];
  const run = await at.start(nodes, "--values", '"Remember the milk"');
  await at.ok("wait", run);
  await at.ok("save", "rescued", "--run", run);
  const entry = JSON.parse(readFileSync(join(at.home, "library", "rescued.json"), "utf8")) as { graph?: { name?: string; nodes: readonly Record<string, unknown>[] } };
  const saved = entry.graph;
  assert.ok(saved !== undefined);
  assert.equal(saved.nodes.find(({ id }) => id === "a")?.["context"], "Remember the milk");
  const next = at.file("next.json", { ...saved, nodes: saved.nodes.map((node) => node["id"] === "a" ? { ...node, goal: "Do a again." } : node) });
  const amend = await at.ok("amend", run, "--graph", next, "--accept", "*");
  assert.deepEqual([...amend.again].sort(), ["a", "b"]);
  assert.equal((await at.ok("wait", run)).status, "done");
  const count = (prompt: string): number => prompt.split("Remember the milk").length - 1;
  const calls = at.calls();
  const first = calls.find(({ key }) => key.startsWith("a#"));
  const again = calls.findLast(({ key }) => key.startsWith("a#"));
  const b = calls.find(({ key }) => key.startsWith("b#"));
  assert.deepEqual([count(first?.prompt ?? ""), count(again?.prompt ?? ""), count(b?.prompt ?? ""), calls.length], [1, 1, 0, 4], "the seed is in each prompt of a once, and b is not seeded");
});

test("a whole graph that states no width keeps both widths the run was started with", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const first = at.file("first.json", { name: "box", item_concurrency: 2, concurrency: 3, nodes: [agent("a")] });
  const { run } = await at.ok("run", first);
  await at.ok("wait", run);
  const next = at.file("next.json", { name: "box", nodes: [agent("a"), agent("b", { after: ["a"] })] });
  await at.ok("amend", run, "--graph", next);
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  const document = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as { launch: { widths: object } };
  db.close();
  assert.deepEqual(document.launch.widths, { concurrency: 3, item_concurrency: 2 });
  await at.ok("wait", run);
});

test("a whole graph that names itself names the run, unless its launch gave a name", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const first = at.file("first.json", { name: "g", nodes: [agent("a")] });
  const { run } = await at.ok("run", first);
  await at.ok("wait", run);
  const next = at.file("next.json", { name: "renamed", nodes: [agent("a"), agent("b", { after: ["a"] })] });
  await at.ok("amend", run, "--graph", next);
  assert.equal((await at.ok("status", run)).name, "renamed");
  await at.ok("wait", run);
  const second = at.file("second.json", { name: "g", nodes: [agent("a")] });
  const { run: named } = await at.ok("run", second, "--name", "Given");
  await at.ok("wait", named);
  await at.ok("amend", named, "--graph", next);
  assert.equal((await at.ok("status", named)).name, "Given");
  await at.ok("wait", named);
});
