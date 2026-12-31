// The keys only the harness can serve: which a graph may use, and what becomes of a step whose promise is not kept.
import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { amendment, hostEnv, next, open, spoke, view, want, type Host, type Opening, type Run, type Unkept } from "../src/index.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const BEAD = { store: "/beads", id: "wf-1" };
const SERVES = { profile: ["writer", "critic"], repo: true, bead_close: true, display_title: true, read_only: true, mode: true } as const;
const opening = (serves?: Opening["env"]["serves"]): Opening => ({
  // The run dir is a name only: nothing is written below it.
  env: { ...hostEnv(), ...(serves === undefined ? {} : { serves }) }, model: { provider: "test", modelId: "test" }, runDir: "/tmp/weef-keys",
});
const hostOf = (unkept?: Unkept): Host => ({
  nowMs: 0, draw: () => 0, files: NO_FILES, ...(unkept === undefined ? {} : { unkept }),
});

function opened(nodes: readonly JsonObject[], unkept?: Unkept): Run {
  const door = open({ name: "keys", nodes: [...nodes] }, opening(SERVES), hostOf(unkept));
  assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
  return door.run;
}

/** Ends every round there is with an answer of 100 tokens. */
function answered(run: Run, unkept: Unkept, answer: JsonValue = { ok: true }): Run {
  const rounds = Object.fromEntries(want(run).prompts.map(({ id }) => [id, { state: "ended", endedAtMs: 0, turns: spoke(answerFence(answer)).map((turn) => ({ ...turn, inputTokens: 100 })) } as const]));
  return next(run, { rounds }, hostOf(unkept));
}
const recordOf = (run: Run, id: string): JsonObject => (want(run).records as unknown as Record<string, JsonObject>)[id] ?? {};

test("a graph may use the harness keys that the host serves, and no other, at the start and in an amendment", () => {
  const plain = { name: "keys", nodes: [agent("a")] };
  for (const [key, value, serves] of [["repo", "/src", { repo: true }], ["bead_close", BEAD, { bead_close: true }], ["profile", "writer", { profile: ["writer"] }],
    ["display_title", "Fix it", { display_title: true }], ["read_only", true, { read_only: true }], ["mode", "single_call", { mode: true }], ["toolsets", ["web"], undefined]] as const) {
    const graph = { name: "keys", nodes: [agent("a", { [key]: value as JsonValue })] };
    const door = open(graph, opening(), hostOf());
    assert.ok("refused" in door && door.refused.errors.some(({ node, field }) => node === "a" && field === key), `${key} was let in`);
    if (serves === undefined) continue;
    assert.ok("run" in open(graph, opening(serves), hostOf()), `${key} was refused`);
    const door2 = open(plain, opening(), hostOf());
    assert.ok("run" in door2);
    assert.ok("refused" in amendment(door2.run, graph, opening()), `${key} was let in by an amendment`);
    assert.ok("launch" in amendment(door2.run, graph, opening(serves)), `${key} was refused by an amendment`);
  }
  const unknown = open({ name: "keys", nodes: [agent("a", { profile: "nobody" })] }, opening(SERVES), hostOf());
  assert.ok("refused" in unknown);
  assert.match(unknown.refused.error, /profile 'nobody' cannot be used: this host has \['critic', 'writer'\]/u);
});

test("the profile of a step goes with every prompt of it", () => {
  const { prompts } = want(opened([agent("a", { profile: "writer" }), agent("b")]));
  assert.deepEqual(prompts.map(({ key, launch }) => [key, launch.profile]), [["a#0", "writer"], ["b#0", undefined]]);
});

test("what an agent may do, and what its session is called, go with every prompt of it", () => {
  const { prompts } = want(opened([
    agent("a", { display_title: "Look at it", read_only: true }), agent("b", { read_only: false, mode: "agent" }),
    agent("fan", { read_only: true, fanout: { items: ["x", "y"] }, goal: "do {item}" }),
  ]));
  assert.deepEqual(prompts.map(({ key, launch: { title, readOnly, singleCall } }) => [key, title, readOnly, singleCall]), [
    ["a#0", "Look at it", true, undefined], ["b#0", undefined, undefined, undefined], ["fan#0", undefined, true, undefined], ["fan#1", undefined, true, undefined],
  ]);
});

test("an agent that answers once has two turns and five minutes, whatever the graph gives the others", () => {
  const door = open({ name: "keys", defaults: { max_turns: 40, timeout: 900 }, nodes: [
    agent("once", { mode: "single_call" }), agent("less", { mode: "single_call", timeout: 60, max_turns: 1 }), agent("other"),
  ] }, opening(SERVES), hostOf());
  assert.ok("run" in door);
  assert.deepEqual(want(door.run).prompts.map(({ key, launch: { singleCall, turnCap, wallS } }) => [key, singleCall, turnCap?.value, wallS]), [
    ["once#0", true, 2, 300], ["less#0", true, 1, 60], ["other#0", undefined, 40, 900],
  ]);
  assert.deepEqual(door.warnings.map((row) => (typeof row === "string" ? row : row.node)), ["other"]);
});

test("a step that left changes in its repository has failed, and says what it did and what that cost", () => {
  const asked: unknown[] = [];
  const dirty: Unkept = (promise) => { asked.push(promise); return "/src has 1 change that nobody committed:  M a.ts"; };
  const run = answered(opened([agent("a", { repo: "/src" }), agent("b"), agent("last", { after: ["a"] })]), dirty);
  const { status, errorClass, error, output, spend, attempts } = recordOf(run, "a");
  assert.deepEqual({ status, errorClass, error, output, spend, attempts }, {
    status: "failed", errorClass: "incomplete_work", error: "/src has 1 change that nobody committed:  M a.ts", output: { ok: true }, spend: 100, attempts: 1,
  });
  assert.equal(recordOf(run, "b")["status"], "done");
  assert.deepEqual(asked, [{ repo: "/src" }], "it is asked once, and of no step that promises nothing");
  assert.equal(view(run).steps.find(({ id }) => id === "a")?.state, "failed");
  assert.equal(recordOf(answered(opened([agent("a", { repo: "/src" })]), () => undefined), "a")["status"], "done");
});

test("a step that failed is not asked what it promised", () => {
  const run = opened([agent("a", { repo: "/src", bead_close: BEAD })]);
  const ended = next(run, { rounds: { "a#0/1": { state: "ended", turns: [], endedAtMs: 0, death: { kind: "exit", code: 1, capture: "broke" } } } }, hostOf(() => assert.fail("asked")));
  assert.equal(recordOf(ended, "a")["errorClass"], "unknown");
});

test("a step that says it closed a bead has failed when the bead is open, unless it claims nothing", () => {
  const open: Unkept = (promise) => "bead" in promise ? `${promise.bead.id} is in_progress` : undefined;
  const run = answered(opened([agent("a", { bead_close: BEAD })]), open);
  assert.deepEqual([recordOf(run, "a")["errorClass"], recordOf(run, "a")["error"]], ["bead_close", "bead_close_unproven: wf-1: wf-1 is in_progress"]);
  const honest = answered(opened([agent("a", { bead_close: BEAD })]), () => assert.fail("asked"), { note: "close-pending: another agent has it" });
  assert.equal(recordOf(honest, "a")["status"], "done");
  // An echo is recorded in the wake that opens the run.
  assert.equal(recordOf(opened([{ id: "e", type: "echo", output: { ok: true }, bead_close: BEAD }, agent("b", { after: ["e"] })], open), "e")["errorClass"], "bead_close");
});

test("a fan-out is asked for its promise once, when all of it is done", () => {
  let asked = 0;
  const count: Unkept = () => { asked += 1; return undefined; };
  let run = opened([agent("fan", { repo: "/src", fanout: { goal: "do {item}", items: ["p", "q", "r"] } })], count);
  while (want(run).result === undefined) run = answered(run, count);
  assert.deepEqual([recordOf(run, "fan")["status"], asked], ["done", 1]);
});
