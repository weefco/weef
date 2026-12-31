// Text to the agents of a step: in the prompt of one that starts, and in the turn of one that is at work.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { agent, driverOf, home, verdict } from "./home.ts";
import { standinGateway } from "./standin/gateway.ts";
import { waits } from "./support.ts";

type Steered = { readonly delivered: boolean; readonly missed?: Readonly<Record<string, string>>; readonly says: string };
const HEAD = "## Late steering from the orchestrator";
const quick = { answer: { ok: true } };
const chain = [agent("a"), agent("b", { after: ["a"] }), agent("c", { after: ["b"] })];

function steering(t: TestContext, ...args: Parameters<typeof home>) {
  const at = home(...args);
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  const steer = async (run: string, step: string, ...text: readonly string[]): Promise<Steered & { readonly code: number | null; readonly no: string }> => {
    const { out, code, no } = await at.say("steer", run, step, ...text);
    return { ...(out as unknown as Steered), code, no };
  };
  return { ...at, gateway, steer };
}
/** The lines a prompt has under the heading for late text. Nothing without one. */
const lateIn = (prompt: string | undefined): readonly string[] | undefined => prompt?.split(`\n\n${HEAD}\n`)[1]?.split("\n\n", 1)[0]?.split("\n");

test("a step that has not started gets every text with its first prompt, right before the words on how to answer", async (t) => {
  const at = steering(t, chain, { a: waits("a"), "*": quick });
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  const said = await at.steer(run, "b", "MARK-ONE use the small font");
  assert.deepEqual([said.code, said.delivered, said.missed], [0, false, undefined]);
  assert.match(said.says, /first prompt/u);
  await at.steer(run, "b", "MARK-TWO and the wide margin");
  await at.steer(run, "c", "MARK-THREE be brief");
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  const [first = ""] = at.promptsOf(run, "b#0");
  assert.equal(at.promptsOf(run, "b#0").length, 1);
  assert.ok(first.includes(`\n\n${HEAD}\n- MARK-ONE use the small font\n- MARK-TWO and the wide margin\n\nFinish your answer with ONE fenced`), first);
  assert.ok(first.indexOf("## Inputs") < first.indexOf(HEAD), "it comes after the inputs");
  assert.deepEqual([lateIn(at.promptsOf(run, "a#0")[0]), lateIn(at.promptsOf(run, "c#0")[0])], [undefined, ["- MARK-THREE be brief"]]);
});

test("a step at work gets the text in its turn, and no other prompt says it", async (t) => {
  const at = steering(t, chain, { a: waits("a"), "*": quick });
  await at.gateway.up();
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  const said = await at.steer(run, "a", "MARK-ONE use the small font");
  assert.deepEqual([said.code, said.delivered], [0, true], said.no);
  assert.deepEqual(at.gateway.steered.map(({ text }) => text), ["MARK-ONE use the small font"]);
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.deepEqual(["a#0", "b#0", "c#0"].flatMap((key) => at.promptsOf(run, key).map(lateIn)), [undefined, undefined, undefined]);
});

test("a text that cannot reach a step at work is kept: its next start has it, and so has one that starts over", async (t) => {
  const at = steering(t, chain, { "a#0": waits("a", { exit: 3 }), "*": quick });
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  const missed = await at.steer(run, "a", "MARK-ONE nobody listens");
  assert.deepEqual([missed.code, missed.delivered, missed.missed], [0, false, { "a#0": "gateway absent: not ready" }]);
  await at.gateway.up();
  assert.equal((await at.steer(run, "a", "MARK-TWO it has this one")).delivered, true);
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "failed");
  assert.equal((await at.say("retry", run)).code, 0);
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.deepEqual(at.promptsOf(run, "a#0").map(lateIn), [undefined]);
  assert.deepEqual(at.promptsOf(run, "a#0@1").map(lateIn), [["- MARK-ONE nobody listens", "- MARK-TWO it has this one"]]);
});

test("agents that are asked for a better answer hear only what is new to the conversation each is in", async (t) => {
  const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
  const at = steering(t, [agent("a"), agent("f", { after: ["a"], goal: "do {item}", schema, retry: { transient: 0, bounded: 1 }, fanout: { items: ["x", "y"] } })],
    { a: waits("a"), f: [waits("f"), { answer: { n: 1 } }] });
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  await at.steer(run, "f", "MARK-ONE from the start");
  at.letGo("a");
  await at.until(run, ({ f }) => f?.items?.length === 2 && f.items.every(({ state }) => state === "running"));
  const { delivered, missed } = await at.steer(run, "f", "MARK-TWO count again");
  assert.deepEqual([delivered, Object.keys(missed ?? {})], [false, ["f#0", "f#1"]]);
  at.letGo("f");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  for (const key of ["f#0", "f#1"]) {
    const [first, second = "", ...more] = at.promptsOf(run, key);
    assert.deepEqual([lateIn(first), more], [["- MARK-ONE from the start"], []]);
    assert.match(second, /^Your previous answer failed schema validation/u);
    assert.ok(second.endsWith(`\n\n${HEAD}\n- MARK-TWO count again`), second);
  }
});

test("a prompt that says the whole task again says its texts again: the agent may have lost what it was told", async (t) => {
  const at = steering(t, [agent("a"), agent("b", { after: ["a"], retry: { transient: 1, bounded: 0 } })], { a: waits("a"), b: [{ error: "HTTP 503: overloaded" }, quick] });
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  await at.steer(run, "b", "MARK-ONE use the small font");
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.deepEqual(at.promptsOf(run, "b#0").map(lateIn), [["- MARK-ONE use the small font"], ["- MARK-ONE use the small font"]]);
});

test("what does not take text says so, and nothing is kept", async (t) => {
  const at = steering(t, [agent("a"), { id: "g", type: "gate", question: "Go?", options: ["yes", "no"], after: ["a"] }, agent("b", { after: ["g"] })], { "*": quick });
  const run = await at.start();
  await at.until(run, (_steps, { state }) => state === "held");
  const refusals = async (...texts: readonly (readonly string[])[]): Promise<readonly (readonly [number | null, string])[]> => {
    const all: (readonly [number | null, string])[] = [];
    for (const [step = "", ...text] of texts) {
      const { code, no } = await at.steer(run, step, ...text);
      all.push([code, no]);
    }
    return all;
  };
  assert.deepEqual(await refusals(["a", "x"], ["g", "x"], ["nobody", "x"], ["b", ""], ["b"]), [
    [3, "step 'a' is over (done) and does not start again: amend it"],
    [3, "'g' is a gate, and only an agent takes text: answer it"],
    [3, "the graph has no step 'nobody'"],
    [2, "there is no text to give"],
    [2, "there is no text to give"],
  ]);
  const kept = await at.steer(run, "b", "MARK-B go slowly");
  assert.match(kept.says, /once its gate is answered/u);
  assert.equal((await at.say("release", run, "g", "yes")).code, 0);
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.deepEqual(at.promptsOf(run, "b#0").map(lateIn), [["- MARK-B go slowly"]]);
  assert.deepEqual(await refusals(["b", "x"]), [[3, "the run is over (done), and none of its steps starts again: amend it"]]);
  // The step that refused the text starts over now, and does not have it.
  assert.equal((await at.say("amend", run, "--patch", at.file("p.json", { nodes: { a: { goal: "do a anew" } } }), "--accept", "*")).code, 0);
  await at.until(run, ({ a }) => a?.state === "done");
  assert.deepEqual(["a#0", "a#0@1"].flatMap((key) => at.promptsOf(run, key)).map(lateIn), [undefined, undefined]);
});

test("every item of a fan-out has the text: those at work in their turn, the others with their first prompt", async (t) => {
  const items = agent("f", { after: ["a"], goal: "do {item}", fanout: { items: ["x", "y"] } });
  const early = steering(t, [agent("a"), items], { a: waits("a"), "*": quick });
  const first = await early.start();
  await early.until(first, ({ a }) => a?.state === "running");
  assert.equal((await early.steer(first, "f", "MARK-ONE for the wave")).code, 0);
  early.letGo("a");
  assert.equal(verdict(await early.status(first, "wait")), "done");
  assert.deepEqual(["f#0", "f#1"].flatMap((key) => early.promptsOf(first, key).map(lateIn)), [["- MARK-ONE for the wave"], ["- MARK-ONE for the wave"]]);

  const at = steering(t, [agent("a"), items], { a: quick, f: waits("f") });
  await at.gateway.up();
  const run = await at.start("--concurrency", "1");
  await at.until(run, ({ f }) => f?.items?.[0]?.state === "running" && f.items[1]?.state === "pending");
  const said = await at.steer(run, "f", "MARK-TWO halfway");
  assert.deepEqual([said.delivered, at.gateway.steered.length], [true, 1], said.no);
  assert.match(said.says, /first prompt/u);
  at.letGo("f");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.deepEqual(["f#0", "f#1"].flatMap((key) => at.promptsOf(run, key).map(lateIn)), [undefined, ["- MARK-TWO halfway"]]);
});

test("a dead driver and a new goal lose no text, and the agent that worked on hears it in its turn", async (t) => {
  const at = steering(t, chain, { a: waits("a"), "*": quick });
  await at.gateway.up();
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  await at.starts(1);
  process.kill(driverOf(run), "SIGKILL");
  await at.until(run, (_steps, { driven }) => !driven);
  assert.equal((await at.steer(run, "a", "MARK-ONE you are still there")).delivered, true);
  assert.match((await at.steer(run, "b", "MARK-TWO use the small font")).says, /wait takes it up/u);
  assert.equal((await at.say("amend", run, "--patch", at.file("p.json", { nodes: { b: { goal: "do b differently" } } }))).code, 0);
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  const [first = "", ...more] = ["b#0", "b#0@1"].flatMap((key) => at.promptsOf(run, key));
  assert.deepEqual([first.startsWith("do b differently"), lateIn(first), more], [true, ["- MARK-TWO use the small font"], []]);
  assert.deepEqual(at.gateway.steered.map(({ text }) => text), ["MARK-ONE you are still there"]);
  assert.equal((await at.starts(3)).length, 3, "the agent that worked on was asked again");
});
