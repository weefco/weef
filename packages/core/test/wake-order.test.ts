import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import type { Settled } from "../src/engine/state.ts";
import { answered, DIED, RunHost } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "do", ...more });
const fan = (id: string, more: JsonObject = {}, items: JsonObject = { items: ["a", "b"] }): JsonObject =>
  ({ id, type: "agent", fanout: { goal: "do {item}", ...items }, ...more });
const echo = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "echo", output: { v: 1 }, ...more });
const NOTHING: Settled = { status: "done", output: { items: [], ok: 1 } };
/** Dies of a list that resolves to nothing, which aborts the run. */
const EMPTY = fan("empty", { after: ["seed"] }, { items_from: "seed.items" });
const FILE = { effects: [{ file: "x.md" }] };

/** Each entry is the children that end before the next wake. */
async function play(nodes: readonly JsonObject[], ends: readonly Readonly<Record<string, Settled>>[], more: JsonObject = {}) {
  const run = new RunHost({ ...typedGraph({ name: "wake-order", nodes: [...nodes], ...more }), width: { nodes: 6, items: 2 } });
  run.files.set("x.md", "a page");
  await run.wake(false);
  for (const wave of ends) {
    for (const [key, settled] of Object.entries(wave)) run.end(key, settled);
    await run.wake(false);
  }
  const statuses = () => Object.fromEntries(Object.entries(run.checkpoint.records).map(([id, record]) => [id, record?.status]));
  return { run, statuses, running: run.running().map(({ key }) => key) };
}
const done = (...keys: string[]) => Object.fromEntries(keys.map((key) => [key, answered(key)]));

test("an echo that owes a file may be the only thing left to do", async () => {
  assert.deepEqual((await play([echo("e", FILE)], [])).statuses(), { e: "done" });
  assert.deepEqual((await play([fan("f"), echo("e", { after: ["f"], ...FILE })], [done("f#0", "f#1")])).statuses(), { f: "done", e: "done" });
});

test("what waits for a fan starts in the wake that closes it, whatever else runs", async () => {
  const { running } = await play([agent("slow"), fan("f"), agent("next", { after: ["f"] })], [done("f#0", "f#1")]);
  assert.deepEqual(running, ["slow#0", "next#0"]);
});

test("a wake that ends a straggler asks for the next one, which closes the fan", async () => {
  const racing = fan("f", {}, { items: ["a", "b"], quorum: 1, quorum_drain_s: 0 });
  const { run, running, statuses } = await play([agent("slow"), racing, agent("next", { after: ["f"] })], [done("f#0"), {}, {}]);
  assert.deepEqual([running, statuses()], [["slow#0"], {}]);
  assert.equal((JSON.parse(run.stored ?? "") as { wakeAtMs?: number }).wakeAtMs, run.nowMs);
  await run.wake(false);
  assert.deepEqual([run.running().map(({ key }) => key), statuses()], [["slow#0", "next#0"], { f: "done" }]);
});

test("a consolidate node whose inputs cannot be read names every item missing", async () => {
  const { run, statuses } = await play([fan("f"), agent("fold", { after: ["f"], consolidate: { from: "f", batch: 2 }, inputs: ["f.items"] })], [done("f#0", "f#1"), {}]);
  assert.deepEqual([statuses(), run.verdict], [{ f: "done", fold: "done" }, "done"]);
  assert.deepEqual((run.checkpoint.records["fold" as never] as { output: JsonObject }).output["missing"], [0, 1]);
});

test("an aborted run closes every fan it had started", async () => {
  const beside = await play([agent("seed"), fan("f"), EMPTY], [{ "seed#0": NOTHING }, done("f#0", "f#1")]);
  assert.deepEqual([beside.statuses(), beside.run.verdict], [{ seed: "done", empty: "failed", f: "done" }, "failed"]);
  // One wave below the death, and opened by the wake that raised the flag.
  const below = await play([agent("seed"), agent("a"), echo("b", { after: ["a"] }), fan("f", { after: ["b"] }), EMPTY],
    [{ "seed#0": NOTHING, ...done("a#0") }, done("f#0", "f#1")]);
  assert.equal(below.statuses()["f"], "done");
});

test("an aborted run starts no agent that a step of the aborting wake made ready", async () => {
  // `passed` settles without running, just ahead of the death, and `behind` waits for nothing else.
  const { run, statuses } = await play([agent("seed"), echo("one"), echo("two", { after: ["one"] }),
    agent("passed", { after: ["seed"], when: "out.seed.ok == 2", on_skip: "pass" }), { ...EMPTY, after: ["seed", "two"] }, agent("behind", { after: ["passed"] })],
  [{ "seed#0": NOTHING }]);
  assert.deepEqual([statuses(), run.verdict], [{ one: "done", two: "done", seed: "done", passed: "done", empty: "failed" }, "failed"]);
});

test("an aborted run still runs on_exit, once, and says what aborted it", async () => {
  const { run, statuses } = await play([agent("a", { on_fail: "abort" }), agent("b", { after: ["a"] }), agent("post")],
    [{ "a#0": DIED }, done("post#0"), {}], { on_exit: "post" });
  assert.deepEqual([statuses(), run.verdict], [{ a: "failed", post: "done" }, "failed"]);
});
