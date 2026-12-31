import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { answerFence } from "../src/engine/answer.ts";
import { sha256Hex } from "../src/grammar/wire.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import {
  amendment, drive, hostEnv, open, spoke, tell, trace, view, want,
  type Command, type Harness, type Host, type Prompt, type Receipt, type Round, type RoundEnd, type Run, type View,
} from "../src/index.ts";
import { gauntletCase, rng, type Rng } from "./support/gen.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const OPENING = { env: hostEnv(), model: { provider: "test", modelId: "test" } };

/** The run dir is a name only: nothing is written below it. */
function openedRun(graph: JsonObject, host: Host, runDir = "/tmp/weef-commands"): Run {
  const door = open(graph, { ...OPENING, runDir }, host);
  assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
  return door.run;
}

class World {
  run: Run;
  nowMs = 1_000_000;
  /** Every prompt that was ever sent, in order. */
  readonly sent: Prompt[] = [];
  readonly rounds: Record<string, Round> = {};
  #commands = 0;

  constructor(graph: JsonObject) {
    this.run = openedRun(graph, this.host);
    this.#settle();
  }

  get host(): Host { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }
  get view(): View { return view(this.run); }
  get atWork(): readonly string[] { return want(this.run).prompts.map(({ key }) => key); }
  state(step: string): string { return this.view.steps.find(({ id }) => id === step)?.state ?? "missing"; }
  record(step: string): JsonObject { return (want(this.run).records as unknown as Record<string, JsonObject>)[step] ?? {}; }

  /** Ends the round that runs under that key: with an answer, or with a death. */
  end(key: string, how: JsonValue | "dies" = { ok: key }, tokens = 0): this {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined, `${key} is not at work, but ${this.atWork.join(" ")}`);
    this.rounds[prompt.id] = how === "dies"
      ? { state: "ended", turns: spoke("no").map((turn) => ({ ...turn, inputTokens: tokens })), endedAtMs: this.nowMs, death: { kind: "exit", code: 1, capture: "it broke" } }
      : { state: "ended", turns: spoke(answerFence(how)).map((turn) => ({ ...turn, inputTokens: tokens })), endedAtMs: this.nowMs };
    this.#settle();
    return this;
  }

  /** What an agent has said by now that goes on, and what that cost. */
  says(key: string, tokens: number): void {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    this.rounds[prompt?.id ?? ""] = { state: "running", turns: spoke("so far").map((turn) => ({ ...turn, inputTokens: tokens })) };
  }

  /** Tells the run something, twice, as an adapter does that died before it knew it had been heard. */
  tell(command: Command extends infer C ? C extends Command ? Omit<C, "id"> : never : never): Receipt {
    this.#commands += 1;
    const whole = { ...command, id: `c${String(this.#commands)}` } as Command;
    this.#settle([whole, whole]);
    const once = JSON.stringify(this.run.receipts);
    this.#settle([whole]);
    assert.equal(JSON.stringify(this.run.receipts), once, "a command that was told again did something");
    return this.run.receipts?.[whole.id] as Receipt;
  }

  amend(change: (graph: { nodes: Record<string, JsonValue>[] }) => void, accept?: readonly string[]): Receipt {
    const graph = structuredClone(this.run.launch.graph) as unknown as { nodes: Record<string, JsonValue>[] };
    change(graph);
    const door = amendment(this.run, graph, { env: OPENING.env });
    assert.ok("launch" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    return this.tell({ do: "amend", launch: door.launch, ...(accept === undefined ? {} : { accept }) });
  }

  #settle(commands: readonly Command[] = []): void {
    let told = commands;
    for (let wakes = 0; ; wakes += 1) {
      assert.ok(wakes < 100, "the run never settles");
      for (const prompt of want(this.run).prompts) {
        if (this.sent.some(({ id }) => id === prompt.id)) continue;
        this.sent.push(prompt);
        this.rounds[prompt.id] ??= { state: "running", turns: [] };
      }
      const before = JSON.stringify(this.run);
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(this.run, told, { rounds: this.rounds }, this.host))) as Run;
      told = [];
      if (JSON.stringify(this.run) === before) return;
    }
  }
}

const goalOf = (graph: { nodes: Record<string, JsonValue>[] }, id: string, goal: string): void => { (graph.nodes.find((node) => node["id"] === id) as Record<string, JsonValue>)["goal"] = goal; };
const steps = (receipt: Receipt): readonly string[] => "again" in receipt ? receipt.again : assert.fail(JSON.stringify(receipt));
const refused = (receipt: Receipt): string => "refused" in receipt ? receipt.refused : assert.fail(JSON.stringify(receipt));

const CHAIN = { name: "chain", nodes: [agent("a"), agent("side"), agent("b", { after: ["a"] }), agent("c", { after: ["b"] })], result: "c" };
const FAN = { name: "fan", item_concurrency: 2, nodes: [
  agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r", "s"] } }), agent("side"), agent("last", { after: ["fan"], inputs: ["fan.items"] }),
], result: "last" };

test("a killed step fails and the others go on", () => {
  const world = new World(CHAIN);
  world.tell({ do: "kill", step: "a" });
  assert.deepEqual([world.state("a"), world.record("a")["errorClass"], world.atWork], ["failed", "killed", ["side#0"]]);
  world.end("side#0");
  assert.equal(world.view.state === "over" && world.view.verdict, "failed");
  assert.equal(refused(world.tell({ do: "kill", step: "side" })), "over");
});

test("a kill reaches a step that has not started, and none that is over or unknown", () => {
  const world = new World(CHAIN);
  world.tell({ do: "kill", step: "c" });
  assert.equal(world.record("c")["errorClass"], "killed");
  world.end("a#0");
  assert.equal(refused(world.tell({ do: "kill", step: "a" })), "step_over");
  assert.equal(refused(world.tell({ do: "kill", step: "nobody" })), "not_found");
  assert.deepEqual(world.atWork, ["side#0", "b#0"]);
});

test("a killed fan-out ends its items at work, starts no other, and keeps what was done", () => {
  const world = new World(FAN);
  world.end("fan#0");
  world.tell({ do: "kill", step: "fan" });
  const rows = (world.record("fan")["output"] as unknown as { all_results: { status: string; error_class?: string }[] }).all_results;
  assert.deepEqual(rows.map((row) => row.error_class ?? row.status), ["done", "killed", "killed", "killed"]);
  assert.deepEqual(world.sent.map(({ key }) => key), ["fan#0", "fan#1", "side#0", "fan#2"]);
  assert.equal(world.state("fan"), "failed");
});

test("a stopped run ends once its on_exit step has run, and that step runs once", () => {
  const world = new World({ ...CHAIN, nodes: [...CHAIN.nodes, agent("bye")], on_exit: "bye" });
  world.end("a#0");
  world.tell({ do: "stop" });
  assert.deepEqual([world.view.state, world.atWork], ["running", ["bye#0"]]);
  assert.match(world.sent.at(-1)?.text ?? "", /"run_status": "stopped"/u);
  assert.equal(refused(world.tell({ do: "stop" })), "over");
  world.end("bye#0");
  assert.deepEqual([world.view.state === "over" && world.view.verdict, world.state("b")], ["stopped", "pending"]);
  world.amend(() => {});
  world.end("side#0@1").end("b#0@1").end("c#0@1");
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
});

test("a gate cannot be killed, and still takes its answer", () => {
  const world = new World({ name: "gate", nodes: [agent("a"), { id: "ok", type: "gate", question: "go on?", options: ["yes", "no"], after: ["a"] }, agent("b", { after: ["ok"] })], result: "b" });
  world.end("a#0");
  assert.equal(refused(world.tell({ do: "kill", step: "ok" })), "no_agent");
  world.tell({ do: "answer", gate: "ok", value: "yes" });
  assert.deepEqual(world.atWork, ["b#0"]);
});

const ASKS = { name: "asks", nodes: [agent("a"), { id: "ok", type: "gate", question: "go on?", options: ["yes", "no"], after: ["a"] }, agent("b", { after: ["ok"] })], result: "b" };

test("a gate takes the answer that came before it asked, and asks nobody", () => {
  const world = new World(ASKS);
  assert.deepEqual(["maybe", "yes: and quickly", "no"].map((value) => { const receipt = world.tell({ do: "answer", gate: "ok", value }); return "refused" in receipt ? receipt.refused : "taken"; }), ["not_an_option", "taken", "duplicate"]);
  const step = world.view.steps.find(({ id }) => id === "ok");
  assert.equal(step?.state === "pending" ? step.answer : undefined, "yes: and quickly");
  world.end("a#0");
  assert.deepEqual([world.atWork, (world.record("ok")["output"] as JsonObject)["answer_detail"], world.view.notices], [["b#0"], "and quickly", []]);
  assert.equal(refused(world.tell({ do: "answer", gate: "ok", value: "no" })), "duplicate");
  assert.equal(refused(world.tell({ do: "answer", gate: "b", value: "no" })), "not_a_gate");
  world.amend((graph) => { goalOf(graph, "a", "another way"); }, ["ok"]);
  world.end("a#0@1");
  assert.equal(world.state("ok"), "asking", "one answer was taken for two questions");
});

test("an answer stands through an amendment, unless that changes its question", () => {
  const world = new World(ASKS);
  world.tell({ do: "answer", gate: "ok", value: "yes" });
  world.amend((graph) => { goalOf(graph, "a", "another way"); });
  world.end("a#0@1");
  assert.deepEqual(world.atWork, ["b#0@1"]);
  const other = new World(ASKS);
  other.tell({ do: "answer", gate: "ok", value: "yes" });
  other.amend((graph) => { const gate = graph.nodes.find(({ id }) => id === "ok"); if (gate !== undefined) gate["question"] = "stop?"; });
  other.end("a#0");
  assert.deepEqual([other.atWork, other.state("ok")], [[], "asking"]);
});

test("an amendment with nothing in it leaves a failed run as it ended", () => {
  const world = new World(CHAIN);
  world.end("a#0", "dies").end("side#0");
  const { notices } = world.view;
  world.amend(() => {});
  assert.deepEqual([world.view.notices, world.view.state === "over" && world.view.verdict], [notices, "failed"]);
});

test("an amendment names added, changed and removed steps, also those that had not run", () => {
  const world = new World(CHAIN);
  const receipt = world.amend((graph) => {
    goalOf(graph, "b", "another b");
    graph.nodes = graph.nodes.filter((node) => node["id"] !== "side");
    graph.nodes.push(agent("new") as Record<string, JsonValue>);
  });
  assert.deepEqual("added" in receipt && [receipt.added, receipt.changed, receipt.removed], [["new"], ["b"], ["side"]]);
  assert.deepEqual("changedFields" in receipt && receipt.changedFields, [{ step: "b", fields: ["goal"] }]);
  assert.deepEqual("keepRunning" in receipt && receipt.keepRunning, ["a"]);
  assert.deepEqual("again" in receipt && receipt.again, []);
});

test("the amendment of a stopped run names the steps that have no result, before and after it is told", () => {
  const world = new World(CHAIN);
  world.end("a#0");
  world.tell({ do: "stop" });
  const door = amendment(world.run, world.run.launch.graph, { env: OPENING.env });
  assert.ok("launch" in door);
  const receipt = world.amend(() => {});
  for (const said of [door, receipt]) assert.deepEqual("again" in said && "pending" in said && [said.again, [...said.pending ?? []].sort()], [[], ["b", "c", "side"]]);
});

test("a stored receipt of the old form is still read and a command told again keeps its receipt", () => {
  const world = new World(CHAIN);
  const old = JSON.parse(JSON.stringify({
    ...world.run,
    receipts: { old: { again: [], ended: ["a#0"] }, refused: { refused: "not_found", why: "the step was not there" } },
  })) as Run;
  const command: Command = { id: "second", do: "kill", step: "a" };
  const once = tell(old, [command], { rounds: {} }, world.host);
  const twice = tell(JSON.parse(JSON.stringify(once)) as Run, [command], { rounds: {} }, world.host);
  assert.deepEqual(once.receipts?.old, { again: [], ended: ["a#0"] });
  assert.deepEqual(once.receipts?.refused, { refused: "not_found", why: "the step was not there" });
  assert.deepEqual(twice.receipts, once.receipts, "a command told again changed its receipt");
  assert.deepEqual(once.receipts?.["second"], { step: "a", ended: [{ step: "a" }], revision: 0 });
});

test("an amendment names a fan-out that starts over also when the run was stopped halfway through its items", () => {
  const world = new World({ name: "fan", nodes: [{ id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } }], result: "fan" });
  world.end("fan#0", { ok: 0 });
  world.tell({ do: "stop" });
  const edited = structuredClone(world.run.launch.graph) as unknown as { nodes: { fanout: { goal: string } }[] };
  (edited.nodes[0] as { fanout: { goal: string } }).fanout.goal = "do {item} another way";
  const plan = amendment(world.run, edited, { env: OPENING.env });
  assert.ok("launch" in plan);
  assert.deepEqual(plan.again, ["fan"]);
  const receipt = world.tell({ do: "amend", launch: plan.launch });
  assert.deepEqual("again" in receipt ? receipt.again : receipt, ["fan"]);
});

test("a stopped run has nothing at work, and an amendment takes it up where it was", () => {
  const world = new World(CHAIN);
  world.end("a#0", { ok: 1 }, 10);
  world.tell({ do: "stop" });
  assert.deepEqual([world.atWork, world.view.state === "over" && world.view.verdict, world.state("b")], [[], "stopped", "pending"]);
  assert.equal(refused(world.tell({ do: "retry" })), "stopped");
  assert.equal(refused(world.tell({ do: "stop" })), "over");
  world.amend(() => {});
  assert.deepEqual(world.atWork, ["b#0@1", "side#0@1"].sort((a, b) => world.atWork.indexOf(a) - world.atWork.indexOf(b)));
  world.end("side#0@1").end("b#0@1").end("c#0@1");
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
  assert.equal(world.sent.filter(({ key }) => key.startsWith("a#")).length, 1, "a finished step ran again");
});

test("a retry runs what failed again, with all that failed because of it, and nothing that was done", () => {
  const world = new World(CHAIN);
  world.end("side#0");
  assert.equal(refused(world.tell({ do: "retry" })), "running");
  world.end("a#0").end("b#0", "dies");
  assert.equal(world.view.state === "over" && world.view.verdict, "failed");
  const failure = world.view.notices.map(({ id }) => id);
  assert.ok(steps(world.tell({ do: "retry" })).includes("b"));
  assert.deepEqual(world.atWork, ["b#0@1"]);
  world.end("b#0@1").end("c#0@1");
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
  assert.ok(world.view.notices.every(({ id }) => !failure.includes(id)), "the second end is not told of");
  assert.equal(refused(world.tell({ do: "retry" })), "nothing_failed");
});

test("a retry decides again on a step that was skipped behind a failure", () => {
  const world = new World({ name: "when", nodes: [agent("a"), agent("b", { after: ["a"], order_only: ["a"], when: "out.a.ok == 'go'", skip_ok: true }), agent("c", { after: ["b"] })], result: "a" });
  world.end("a#0", "dies");
  assert.deepEqual([world.state("b"), world.state("c")], ["skipped", "skipped"]);
  world.tell({ do: "retry" });
  world.end("a#0@1", { ok: "go" }).end("b#0@1").end("c#0@1");
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
});

test("a retried fan-out runs only the items that failed", () => {
  const world = new World(FAN);
  world.end("side#0").end("fan#0").end("fan#1", "dies").end("fan#2", "dies").end("fan#3", "dies");
  assert.equal(world.state("fan"), "failed");
  const whole = new World(FAN);
  whole.end("side#0").end("fan#0").end("fan#1", "dies").end("fan#2", "dies").end("fan#3", "dies").tell({ do: "retry", whole: true });
  assert.deepEqual(whole.atWork, ["fan#0@1", "fan#1@1"]);
  world.tell({ do: "retry" });
  assert.deepEqual(world.atWork, ["fan#1@1", "fan#2@1"]);
  world.end("fan#1@1").end("fan#2@1").end("fan#3@1");
  const last = world.sent.at(-1);
  assert.equal(last?.key, "last#0@1");
  assert.match(last?.text ?? "", /fan#0.*fan#1@1.*fan#3@1/su, "the step after it does not get every answer");
});

test("an amendment runs an edited step again and what stands behind it, once that is accepted", () => {
  const world = new World(CHAIN);
  world.end("a#0").end("b#0");
  const edit = (graph: { nodes: Record<string, JsonValue>[] }): void => { goalOf(graph, "a", "do a another way"); };
  const no = world.amend(edit);
  assert.deepEqual("refused" in no && [no.refused, no.steps], ["would_discard", ["b"]]);
  assert.deepEqual(world.atWork, ["side#0", "c#0"], "a refused amendment changed something");
  assert.deepEqual([...steps(world.amend(edit, ["b"]))].sort(), ["a", "b", "c"]);
  assert.deepEqual(world.atWork, ["side#0", "a#0@1"]);
  assert.match(world.sent.at(-1)?.text ?? "", /another way/u);
  world.end("a#0@1").end("b#0@1").end("c#0@1").end("side#0");
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
});

test("an amendment ends a step it takes out, and starts one it puts in", () => {
  const world = new World(CHAIN);
  const receipt = world.amend((graph) => {
    graph.nodes = graph.nodes.filter((node) => node["id"] !== "side");
    graph.nodes.push(agent("new") as Record<string, JsonValue>);
  });
  assert.deepEqual("ended" in receipt && receipt.ended, [{ step: "side" }]);
  assert.deepEqual(world.atWork, ["a#0", "new#0@1"]);
});

test("an abort stands until the step that caused it is another, or runs again", () => {
  const aborted = (): World => {
    const world = new World({ name: "abort", concurrency: 1, nodes: [agent("a", { on_fail: "abort" }), agent("b", { after: ["a"], after_partial: true }), agent("side"), agent("late", { after: ["side"] })], result: "late" });
    world.end("a#0", "dies").end("side#0").end("late#0");
    assert.deepEqual([world.view.state === "over" && world.view.why, world.atWork], ["aborted by a", []]);
    return world;
  };
  const other = aborted();
  other.amend((graph) => { goalOf(graph, "late", "another"); });
  assert.deepEqual([other.view.state === "over" && other.view.why, other.state("late")], ["aborted by a", "pending"]);
  const mended = aborted();
  mended.amend((graph) => { goalOf(graph, "a", "another"); });
  assert.deepEqual(mended.atWork, ["a#0@1"]);
  mended.end("a#0@1").end("b#0@1");
  assert.equal(mended.view.state === "over" && mended.view.verdict, "done");
  const again = aborted();
  again.tell({ do: "retry" });
  assert.deepEqual(again.atWork, ["a#0@1"]);
});

test("the graph a run holds goes through the door again as it is", () => {
  const world = new World({ ...FAN, defaults: { max_turns: 7 } });
  world.end("fan#0");
  const door = amendment(world.run, world.run.launch.graph, { env: OPENING.env });
  assert.ok("launch" in door);
  assert.deepEqual([door.again, door.ended, door.discarded, door.added, door.changed, door.removed], [[], undefined, [], undefined, undefined, undefined]);
  assert.deepEqual(door.launch.graph, world.run.launch.graph);
});

test("a budget counts what a step cost before it started over", () => {
  const world = new World({ ...CHAIN, budget: { tokens: 100 } });
  world.end("side#0").end("a#0", "dies", 95);
  world.tell({ do: "retry" });
  assert.deepEqual([world.atWork, world.record("a")["errorClass"]], [[], "budget_exhausted"]);
  const step = world.view.steps.find(({ id }) => id === "a");
  assert.equal(step !== undefined && "startedAtMs" in step ? step.startedAtMs : "no such step", undefined, "a step that did not start has the times of its former life");
});

test("a budget counts what an agent had cost that an amendment ended", () => {
  const world = new World({ ...CHAIN, budget: { tokens: 100 } });
  world.says("a#0", 95);
  world.amend((graph) => { goalOf(graph, "a", "another way"); });
  assert.equal(world.record("a")["errorClass"], "budget_exhausted");
});

test("a budget counts the batches of a consolidate step whose fan-out an amendment drops", () => {
  const world = new World({ name: "fold", budget: { tokens: 1000 }, nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
    agent("next", { after: ["tally"] }),
  ], result: "next" });
  world.end("fan#0", { ok: 0 }, 100).end("fan#1", { ok: 1 }, 100);
  assert.deepEqual(world.atWork, ["tally#1", "tally#2"]);
  world.end("tally#1", { consolidated: 1 }, 300).end("tally#2", { consolidated: 1 }, 300);
  assert.equal(world.record("next")["errorClass"], "budget_exhausted");
  world.amend((graph) => { goalOf(graph, "fan", "do {item} another way"); }, ["tally"]);
  world.end("fan#0@1", { ok: 0 }).end("fan#1@1", { ok: 1 });
  world.end("tally#1@1", { consolidated: 1 }).end("tally#2@1", { consolidated: 1 });
  assert.deepEqual(world.atWork, []);
  assert.equal(world.record("next")["errorClass"], "budget_exhausted");
});

test("a budget counts the items of a fan-out whose consolidate step alone starts over", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "tally" });
  world.end("fan#0", { ok: 0 }, 100).end("fan#1", { ok: 1 }, 100).end("tally#1", { consolidated: 1 }, 30);
  assert.equal(world.view.spend, 230);
  world.amend((graph) => { goalOf(graph, "tally", "another way"); });
  assert.equal(world.view.spend, 230, "what was spent before the amendment is gone");
});

test("a retry of a run that failed by a dead end is refused and leaves the run as it was", () => {
  const world = new World({ name: "dead-end", nodes: [
    agent("a"), agent("b", { after: ["a"], when: "out.a.ok == 'go'" }), agent("c", { after: ["a"], when: "out.a.ok == 'go'" }),
  ], result: "c" });
  world.end("a#0", { ok: "no" });
  const why = world.view.state === "over" ? world.view.why : "";
  assert.deepEqual([world.state("b"), world.state("c"), /dead_end/u.test(why)], ["skipped", "skipped", true]);
  assert.equal(refused(world.tell({ do: "retry" })), "nothing_failed");
  assert.deepEqual([world.view.state === "over" && world.view.why, world.atWork], [why, []]);
});

test("no prompt id is used twice, whatever a run is told", () => {
  const world = new World(CHAIN);
  world.end("a#0", "dies").end("side#0");
  world.tell({ do: "retry" });
  world.end("a#0@1");
  world.tell({ do: "stop" });
  world.amend((graph) => { goalOf(graph, "a", "again"); });
  world.end("a#0@2");
  assert.equal(new Set(world.sent.map(({ id }) => id)).size, world.sent.length);
  assert.deepEqual(world.sent.filter(({ key }) => key.startsWith("a#")).map(({ id }) => id), ["a#0/1", "a#0@1/1", "a#0@2/1"]);
});

/** `drive` over a store in a variable, with agents that say nothing until they are let go. */
function driven(graph: JsonObject) {
  // `drive` fills the run dir, so each test has one of its own; the others only name one.
  const runDir = mkdtempSync(join(tmpdir(), "weef-commands-"));
  const lets: Record<string, (value: JsonValue) => void> = {};
  const ended: string[] = [];
  const inbox: Command[] = [];
  const at: { stored?: string; take?: (command: Command) => void; diesOn?: (run: Run) => boolean } = {};
  const load = (): Run | undefined => at.stored === undefined ? undefined : JSON.parse(at.stored) as Run;
  const harness: Harness = {
    load,
    save: (run) => {
      if (at.diesOn?.(run) === true) throw new Error("the driver died");
      at.stored = JSON.stringify(run);
    },
    send: ({ id, key }) => ({
      said: () => [], end: () => { ended.push(key); },
      ended: new Promise<RoundEnd>((resolve) => { lets[key] = (value) => { resolve({ turns: spoke(answerFence(value)), endedAtMs: Date.now() }); }; void id; }),
    }),
    rejoin: () => ({}),
    commands: (take) => { at.take = take; for (const command of inbox) take(command); },
    probe: () => assert.fail("no gate asks for a check"),
  };
  const start = () => drive(harness, () => openedRun(graph, { nowMs: Date.now(), draw: Math.random, files: NO_FILES }, runDir));
  const until = async (what: string, holds: () => boolean): Promise<void> => {
    for (let tries = 0; !holds(); tries += 1) {
      assert.ok(tries < 2000, `it never came to: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { at, lets, ended, inbox, load, start, until };
}

test("drive: an answer that comes while the gate counts down is the one it opens with", async () => {
  const { at, load, start, until } = driven({ name: "gate", nodes: [
    { id: "ok", type: "gate", question: "go on?", options: ["yes", "no"], default_option: "no", hold_timeout: 60 },
    { id: "told", type: "join", after: ["ok"], keys: { said: "ok.answer" } },
  ], result: "told" });
  const over = start();
  await until("asking", () => { const run = load(); return run !== undefined && want(run).gates.length === 1 && at.take !== undefined; });
  at.take?.({ id: "1", do: "answer", gate: "ok", value: "yes" });
  const { result } = await over;
  assert.equal(result?.verdict, "done");
  assert.match(JSON.stringify(trace(load() as Run)), /"yes"/u);
});

test("drive: a stop ends every agent, and the drive with it", async () => {
  const { at, lets, ended, start, until } = driven(CHAIN);
  const over = start();
  await until("at work", () => Object.keys(lets).length === 2);
  at.take?.({ id: "1", do: "stop" });
  assert.equal((await over).result?.verdict, "stopped");
  assert.deepEqual(ended.sort(), ["a#0", "side#0"]);
});

test("drive: a run that is over takes a retry before the drive ends", async () => {
  const { at, inbox, lets, start, until } = driven({ name: "one", nodes: [agent("a")], result: "a" });
  const first = start();
  await until("at work", () => lets["a#0"] !== undefined);
  at.take?.({ id: "1", do: "kill", step: "a" });
  assert.equal((await first).result?.verdict, "failed");
  inbox.push({ id: "2", do: "retry" });
  const second = start();
  await until("at work again", () => lets["a#0@1"] !== undefined);
  lets["a#0@1"]?.({ ok: true });
  assert.equal((await second).result?.verdict, "done");
});

test("drive: a command whose driver dies before it is saved is carried out by the next one, once", async () => {
  const { at, inbox, lets, load, start, until } = driven(CHAIN);
  const first = start();
  await until("at work", () => Object.keys(lets).length === 2);
  at.diesOn = (run) => run.receipts !== undefined;
  const kill: Command = { id: "1", do: "kill", step: "a" };
  inbox.push(kill);
  at.take?.(kill);
  await assert.rejects(first, /the driver died/u);
  assert.equal(load()?.receipts, undefined);
  delete at.diesOn;
  const second = start();
  await until("told", () => load()?.receipts?.["1"] !== undefined);
  lets["side#0"]?.({ ok: true });
  assert.equal((await second).result?.verdict, "failed");
  assert.equal(load()?.wave.records["a" as never]?.["errorClass"], "killed");
});

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261227");
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? 3000 : 200));
const CORPUS = corpusEnv({ argvStableRoots: ["/srv/wf-stable"] });

type Doc = { nodes: Record<string, JsonValue>[] } & Record<string, JsonValue>;
const idOf = (node: Record<string, JsonValue>): string => String(node["id"]);
const stepOfKey = (key: string): string => key.slice(0, key.lastIndexOf("#"));

/** Agents answer with the digest of what they were asked. */
class Played {
  run: Run;
  nowMs = 1_700_000_000_000;
  readonly sent = new Map<string, Prompt>();
  readonly #rounds: Record<string, Round> = {};
  readonly #tape: Readonly<Record<string, { readonly answer?: JsonObject }>>;
  readonly #r: Rng;
  #commands = 0;

  /** The run dir is a name only: nothing is written below it. */
  constructor(graph: JsonObject, tape: Played["tape"], r: Rng) {
    this.#tape = tape;
    this.#r = r;
    const door = open(graph, { env: CORPUS, model: OPENING.model, runDir: "/tmp/weef-commands", args: "concurrency" in graph ? {} : { concurrency: 1 + r.int(3) } }, this.#host);
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    this.run = door.run;
  }

  get tape(): Readonly<Record<string, { readonly answer?: JsonObject }>> { return this.#tape; }
  get #host(): Host { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }
  get over(): boolean { return this.run.ended !== undefined; }

  tell(command: object): Receipt {
    this.#commands += 1;
    const id = `c${String(this.#commands)}`;
    this.#next([{ ...command, id } as Command]);
    return this.run.receipts?.[id] as Receipt;
  }

  /** One thing happens: an agent ends, a gate is answered, or the clock moves. */
  step(dies: (step: string) => boolean): void {
    const { prompts, gates, held, wakeAtMs } = want(this.run);
    const open_ = prompts.filter(({ id }) => this.#rounds[id]?.state !== "ended");
    const asked = held ? gates[0] : undefined;
    // The clock moves for what is due before any agent is out of time: none of them is slow here.
    const wallMs = Math.min(...Object.values(this.run.children).map((child) => child.kind === "agent" ? child.agent.deadlineMs : Infinity));
    const due = wakeAtMs !== undefined && wakeAtMs < wallMs;
    if (asked !== undefined) assert.ok(!("refused" in this.tell({ do: "answer", gate: asked.id, value: asked.options?.[0] ?? "ok" })));
    else if (open_.length > 0 && (!due || this.#r.chance(0.8))) {
      const prompt = this.#r.pick(open_);
      const turns = dies(stepOfKey(prompt.key)) ? spoke("no") : spoke(answerFence(this.#answer(prompt)));
      this.#rounds[prompt.id] = { state: "ended", turns, endedAtMs: this.nowMs, ...(dies(stepOfKey(prompt.key)) ? { death: { kind: "exit", code: 1, capture: "it broke" } } : {}) };
      this.#next([]);
    } else {
      this.nowMs = Math.max(this.nowMs, wakeAtMs ?? this.nowMs);
      this.#next([]);
    }
  }

  #answer({ key, text }: Prompt): JsonObject {
    const [step = "", at = "0"] = [stepOfKey(key), key.slice(key.lastIndexOf("#") + 1).split("@")[0]];
    const entry = this.#tape[`${step}#${at}`] ?? this.#tape[step] ?? this.#tape["*"];
    return { ...entry?.answer, n: sha256Hex(text).slice(0, 12) };
  }

  #next(commands: readonly Command[]): void {
    this.nowMs += 1;
    this.run = JSON.parse(JSON.stringify(tell(this.run, commands, { rounds: this.#rounds }, this.#host))) as Run;
    for (const prompt of want(this.run).prompts) {
      const before = this.sent.get(prompt.id);
      assert.ok(before === undefined || (before.text === prompt.text && this.#rounds[prompt.id]?.state !== "ended" || this.over), `${prompt.id} is asked for twice`);
      this.sent.set(prompt.id, prompt);
      this.#rounds[prompt.id] ??= { state: "running", turns: [] };
    }
  }

  toEnd(dies: (step: string) => boolean = () => false): this {
    for (let steps = 0; !this.over; steps += 1) {
      assert.ok(steps < 2000, "it never ends");
      this.step(dies);
    }
    return this;
  }
}

test("a run that failed, was killed, stopped, amended and retried ends as a clean run of the graph it ended with", () => {
  const met: Record<string, number> = { compared: 0, killed: 0, stopped: 0, amended: 0, retried: 0, discarded: 0, removed: 0, items: 0, answered: 0 };
  for (let seed = SEED; seed < SEED + CASES; seed += 1) {
    const made = gauntletCase(seed, 4 + seed % 12);
    const graph = structuredClone(made.graph) as unknown as Doc;
    // Steps that go on over a failure keep what they made of it, so their graphs have no one end to compare with.
    if (graph.nodes.some((node) => ["on_fail", "after_partial", "order_only", "consolidate", "rework"].some((key) => key in node) || node["wait"] === "any" || (node["fanout"] as JsonObject | undefined)?.["quorum"] !== undefined)) continue;
    // Else a fan-out starts no more once most of its items have answered, and which ones those are is a matter of order.
    for (const { fanout } of graph.nodes) if (fanout !== undefined) (fanout as Record<string, JsonValue>)["quorum_mode"] = "all";
    const r = rng((seed ^ 0x0c0a_11ed) >>> 0);
    const tape = (made.tape as { agents?: Played["tape"] }).agents ?? {};
    const where = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`;
    try {
      const played = new Played(graph, tape, r);
      const doomed = new Set(graph.nodes.filter(() => r.chance(0.2)).map(idOf));
      const dies = (step: string): boolean => doomed.has(step);
      for (let acts = 0; acts < 40; acts += 1) {
        if (!played.over) played.step(dies);
        if (!r.chance(0.2)) continue;
        const now = structuredClone(played.run.launch.graph) as unknown as Doc;
        const what = r.int(5);
        if (what === 0 && !("refused" in played.tell({ do: "kill", step: idOf(r.pick(now.nodes)) }))) count("killed");
        if (what === 1 && r.chance(0.3) && !("refused" in played.tell({ do: "stop" }))) count("stopped");
        if (what === 2) {
          const receipt = played.tell({ do: "retry" });
          if ("again" in receipt) {
            count("retried");
            if (receipt.again.some((id) => played.run.wave.rows[id] !== undefined)) count("items");
          }
        }
        if (what === 3) amend(played, now, r);
        const asks = now.nodes.filter((node) => node["type"] === "gate" && node["wait"] === undefined && node["hold_timeout"] === undefined);
        if (what === 4 && asks.length > 0) {
          const { id, options } = r.pick(asks);
          if (!("refused" in played.tell({ do: "answer", gate: id, value: (options as string[] | undefined)?.[0] ?? "ok" }))) count("answered");
        }
      }
      doomed.clear();
      for (let tries = 0; ; tries += 1) {
        assert.ok(tries < 4, "it does not come to its end");
        played.toEnd();
        const verdict = played.run.ended?.verdict;
        if (verdict === "stopped") amend(played, structuredClone(played.run.launch.graph) as unknown as Doc, undefined);
        else if (verdict !== "failed" || tries > 1 || "refused" in played.tell({ do: "retry" })) break;
      }
      // A fan-out that is done without one of its items is done: no retry runs that item again.
      if (Object.values(played.run.wave.records).some((record) => record?.status === "done" && Number((record.output as JsonObject | null)?.["failed_items"] ?? 0) > 0)) continue;
      const clean = new Played(played.run.launch.graph, tape, rng(1)).toEnd();
      // Each retry of a run that will always abort gets a little further before it does.
      if (clean.run.ended?.closer?.kind === "aborted") continue;
      assert.deepEqual(trace(played.run), trace(clean.run));
      count("compared");
    } catch (cause) {
      throw new Error(`${where}: ${(cause as Error).message}`, { cause });
    }
  }
  if (CASES >= 200) for (const [what, times] of Object.entries(met)) assert.ok(times > 0, `no run ever had: ${what}`);
  if (process.env["SHOW_MET"] !== undefined) console.log(JSON.stringify(met));

  function count(what: string): void { met[what] = (met[what] ?? 0) + 1; }

  /** Edits a goal, or takes out a step that nobody names, or changes nothing. */
  function amend(played: Played, now: Doc, r: Rng | undefined): void {
    const agents = now.nodes.filter((one) => one["type"] === "agent");
    if (r?.chance(0.6) === true && agents.length > 0) {
      const node = r.pick(agents);
      node["goal"] = `${String(node["goal"])}, edited`;
    } else if (r !== undefined) {
      const free = now.nodes.filter((one) => idOf(one) !== now["result"] && idOf(one) !== now["on_exit"] && !JSON.stringify(now.nodes.filter((other) => other !== one)).includes(`"${idOf(one)}`)
        && !JSON.stringify(now.nodes.filter((other) => other !== one)).includes(`.${idOf(one)}.`));
      if (free.length > 0 && now.nodes.length > 3) {
        const gone = r.pick(free);
        now.nodes = now.nodes.filter((one) => one !== gone);
        count("removed");
      }
    }
    const door = amendment(played.run, now, { env: CORPUS });
    if ("refused" in door) return;
    // An answer that came early may be taken in the same wake, and its gate is a finished step too.
    const receipt = played.tell({ do: "amend", launch: door.launch, accept: now.nodes.map(idOf) });
    assert.ok("again" in receipt, JSON.stringify(receipt));
    count("amended");
    if (door.discarded.length > 0) count("discarded");
  }
});
