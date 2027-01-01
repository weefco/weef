import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { corpusEnv } from "./recorded/corpus-env.ts";
import { answerFence } from "../src/engine/answer.ts";
import { sha256Hex } from "../src/grammar/wire.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import {
  amendment, drive, hostEnv, open, spoke, tell, trace, view, want,
  type Command, type Harness, type Host, type Prompt, type Receipt, type Round, type RoundEnd, type Run, type View,
} from "../src/index.ts";
import { gauntletCase, rng, type Rng } from "./support/gen.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const OPENING = { env: { ...hostEnv(), serves: { repo: true as const, exec: true as const } }, model: { provider: "test", modelId: "test" } };

/** How every check and every command of an `exec` step ends here, as soon as it is asked for. */
const PASSED = { lastExit: 0, stdoutTail: "", stderrTail: "", command: { kind: "ran" as const, exit: 0, timedOut: false, durationMs: 1, stdout: { bytes: 0, head: "" }, stderr: { bytes: 0, head: "" } } };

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
  /** The files of the run dir by path. */
  readonly files: Record<string, string>;
  /** The repositories with work in them that nobody has committed. */
  readonly dirty = new Set<string>();
  #commands = 0;

  constructor(graph: JsonObject, files: Record<string, string> = {}) {
    this.files = files;
    this.run = openedRun(graph, this.host);
    this.#settle();
  }

  get host(): Host {
    return {
      nowMs: this.nowMs, draw: () => 0,
      files: { ...NO_FILES, read: (path) => this.files[path] === undefined ? undefined : Buffer.from(this.files[path]) },
      unkept: (promise) => "repo" in promise && this.dirty.has(promise.repo) ? "it has uncommitted changes" : undefined,
    };
  }
  get view(): View { return view(this.run); }
  get atWork(): readonly string[] { return want(this.run).prompts.map(({ key }) => key); }
  state(step: string): string { return this.view.steps.find(({ id }) => id === step)?.state ?? "missing"; }
  record(step: string): JsonObject { return (want(this.run).records as unknown as Record<string, JsonObject>)[step] ?? {}; }

  /** Ends the round that runs under that key: with an answer, or with a death. */
  end(key: string, how: JsonValue | "dies" = { ok: key }, tokens = 0, printed = "it broke"): this {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined, `${key} is not at work, but ${this.atWork.join(" ")}`);
    this.rounds[prompt.id] = how === "dies"
      ? { state: "ended", turns: spoke("no").map((turn) => ({ ...turn, inputTokens: tokens })), endedAtMs: this.nowMs, death: { kind: "exit", code: 1, capture: printed } }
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
      const probes = Object.fromEntries(want(this.run).probes.map(({ id }) => [id, PASSED]));
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(this.run, told, { rounds: this.rounds, probes }, this.host))) as Run;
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

test("steps that are written with their keys in another order are the run's own, and the answer to one of them stands", () => {
  const turned = (value: JsonValue): JsonValue => Array.isArray(value) ? value.map(turned)
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, one]) => [key, turned(one)])) : value;
  const world = new World(ASKS);
  world.tell({ do: "answer", gate: "ok", value: "yes" });
  world.amend((graph) => { graph.nodes = turned(graph.nodes) as typeof graph.nodes; });
  world.end("a#0");
  assert.deepEqual(world.atWork, ["b#0@1"]);
  // The order of what a gate offers is another matter.
  const other = new World(ASKS);
  other.tell({ do: "answer", gate: "ok", value: "yes" });
  other.amend((graph) => { graph.nodes = (turned(graph.nodes) as typeof graph.nodes).map((node) => node.id === "ok" ? { ...node, options: ["no", "yes"] } : node); });
  other.end("a#0");
  assert.deepEqual([other.atWork, other.state("ok")], [[], "asking"]);

  // A driver of any version is handed the text that it has.
  let judged = 0;
  for (let seed = 0; seed < 60; seed += 1) {
    const opened = open(gauntletCase(seed, 6).graph, { ...OPENING, runDir: "/tmp/weef-commands" }, world.host);
    if ("refused" in opened) continue;
    const { graph } = opened.run.launch;
    const door = amendment(opened.run, turned(graph), { env: OPENING.env });
    assert.ok("launch" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    assert.deepEqual([door.again, door.changed], [[], undefined], String(seed));
    assert.equal(JSON.stringify(door.launch.graph["nodes"]), JSON.stringify(graph["nodes"]), String(seed));
    judged += 1;
  }
  assert.ok(judged > 30, String(judged));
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

/** What lets a step run although `a` before it has failed: it is only ordered after that one, or a join between them took what there was. */
const BEHIND: readonly { readonly what: string; readonly between: readonly JsonObject[]; readonly where: JsonObject }[] = [
  { what: "order_only", between: [], where: { after: ["a"], order_only: ["a"] } },
  { what: "a join that waits for any", between: [agent("c"), { id: "any", type: "join", after: ["a", "c"], wait: "any", keys: { of: "c.ok" } }], where: { after: ["any"] } },
];

test("a retry counts what a step had cost that died behind a failure and was caught, and so does the budget", () => {
  for (const { what, between, where } of BEHIND) for (const budget of [1000, 65]) {
    const world = new World({ name: "behind", budget: { tokens: budget }, nodes: [agent("a"), ...between, agent("b", { ...where, on_fail: "skip" })] });
    world.end("a#0", "dies", 10);
    if (world.atWork.includes("c#0")) world.end("c#0");
    world.end("b#0", "dies", 50);
    assert.deepEqual([world.state("a"), world.state("b"), world.view.spend], ["failed", "skipped", 60], what);
    assert.deepEqual(steps(world.tell({ do: "retry" })), ["a", "b"], what);
    assert.deepEqual([world.view.spend, world.atWork.includes("a#0@1")], [60, budget === 1000], what);
    if (budget === 65) assert.deepEqual([world.record("a")["errorClass"], world.view.state === "over" && world.view.verdict], ["budget_exhausted", "partial"], what);
  }
});

test("a retry keeps the answers of a fan-out that died behind a failure and was caught, unless `whole` asks", () => {
  for (const { what, between, where } of BEHIND) for (const whole of [false, true]) {
    const world = new World({ name: "behind", nodes: [
      agent("a"), ...between, { id: "fan", type: "agent", goal: "do {item}", ...where, on_fail: "skip", retry: { transient: 0, bounded: 0 }, fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    ] });
    world.end("a#0", "dies", 10);
    if (world.atWork.includes("c#0")) world.end("c#0");
    world.end("fan#0", { ok: "first" }, 50).end("fan#1", "dies", 5);
    assert.deepEqual([world.state("fan"), world.view.spend], ["skipped", 65], what);
    world.tell({ do: "retry", whole });
    world.end("a#0@1", { ok: 1 }, 10);
    assert.deepEqual([[...world.atWork].sort(), world.view.spend], [whole ? ["fan#0@1", "fan#1@1"] : ["fan#1@1"], 75], what);
    if (whole) world.end("fan#0@1", { ok: "second" }, 50);
    world.end("fan#1@1", { ok: "second" }, 5);
    const rows = (world.record("fan")["output"] as unknown as { all_results: { output: JsonValue }[] }).all_results;
    assert.deepEqual(rows.map(({ output }) => output), [{ ok: whole ? "second" : "first" }, { ok: "second" }], what);
    assert.deepEqual([world.view.state === "over" && world.view.verdict, world.view.spend], ["done", whole ? 130 : 80], what);
  }
});

test("a retry starts a caught fan-out whole when its list is made anew, and counts what it had cost", () => {
  const world = new World({ name: "fold", item_concurrency: 1, nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
    agent("redo", { after: ["fold"], after_partial: true, on_fail: "skip", fanout: { goal: "redo {item}", items_from: "fold.missing", quorum: 2 } }), agent("next", { after: ["fold"] }),
  ] });
  for (const at of [0, 1, 2, 3]) world.end(`fan#${String(at)}`, { ok: at });
  world.end("fold#1").end("fold#2", "dies").end("fold#3", "dies").end("fold#4").end("redo#0", { redid: 1 }, 20).end("redo#1", "dies", 3);
  assert.deepEqual([world.state("redo"), world.state("next"), steps(world.tell({ do: "retry" })), world.view.spend], ["skipped", "failed", ["fold", "next", "redo"], 23]);
  world.end("fold#5@1").end("fold#6@1", "dies");
  assert.deepEqual(world.atWork, ["redo#0@1"]);
  assert.match(world.sent.at(-1)?.text ?? "", /redo 2/u, "an answer to an item of the old list stands for one of the new");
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

test("an aborted run begins no consolidate step that is edited", () => {
  const world = new World({ name: "abort", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }), agent("side", { on_fail: "abort" }),
  ], result: "fold" });
  world.end("fan#0").end("fan#1").end("fold#1").end("side#0", "dies");
  world.amend((graph) => { goalOf(graph, "fold", "another"); }, ["fold"]);
  assert.deepEqual([world.view.state === "over" && world.view.why, world.atWork, world.state("fold")], ["aborted by side", [], "pending"]);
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

test("a killed consolidate step names its killed batches, not unreadable inputs", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "fold" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 });
  assert.deepEqual(world.atWork, ["fold#1", "fold#2"]);
  world.tell({ do: "kill", step: "fold" });
  const record = world.record("fold");
  assert.deepEqual([world.state("fold"), record["errorClass"], record["error"]],
    ["failed", "precondition", "no item was taken in: batch 1 failed (killed): killed by its owner; batch 2 failed (killed): killed by its owner"]);
  assert.deepEqual([(record["output"] as JsonObject)["consolidated"], (record["output"] as JsonObject)["missing"]], [0, [0, 1]]);
});

test("a consolidate step says what its batches died of, in short, and the view says it for each of them", () => {
  const words = ["HTTP 401", "no such model", "the connection was lost", "out of memory"].map((why) => `${why} ${"and so on ".repeat(17)}`.trim());
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: words.map((_, at) => at), quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }), agent("report", { after: ["fold"], after_partial: true }),
  ], result: "fold" });
  words.forEach((_, at) => { world.end(`fan#${String(at)}`, { ok: at }); });
  const died = (): unknown => world.view.steps.find(({ id }) => id === "fold")?.items?.map((item) => "error" in item && item.error);
  const all = words.map((why) => `child exited rc=1: ${why}`);
  words.forEach((why, at) => { world.end(`fold#${String(at + 1)}`, "dies", 0, why); });
  const error = String(world.record("fold")["error"]);
  assert.ok(error.startsWith(`no item was taken in: batch 1 failed (unknown): ${all[0] ?? ""}; batch 2 failed (unknown): ${all[1] ?? ""}; batch 3`), error);
  assert.deepEqual([error.length <= "no item was taken in: ".length + 900, died()], [true, all]);
  world.tell({ do: "retry" });
  words.forEach((why, at) => { world.end(`fold#${String(at + 5)}@1`, ...(at === 2 ? ["dies", 0, why] as const : [])); });
  assert.deepEqual([world.state("fold"), died()], ["partial", [undefined, undefined, all[2], undefined]]);
});

test("a retry asks the dead batches of a consolidate step again", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"] } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
    agent("side"),
  ], result: "side" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("fan#2", { ok: 2 }).end("fan#3", { ok: 3 });
  world.end("fold#1", "dies", 30).end("fold#2", "dies", 30).end("side#0", "dies");
  assert.equal(world.view.state === "over" && world.view.verdict, "failed");
  const asked = world.sent.filter(({ key }) => key.startsWith("fold#")).length;
  world.tell({ do: "retry" });
  assert.equal(world.view.spend, 60, "a dead batch was paid for twice");
  assert.deepEqual([...world.atWork].sort(), ["fold#3@1", "fold#4@1", "side#0@1"], "a dead batch was not asked again");
  assert.equal(world.sent.filter(({ key }) => key.startsWith("fold#")).length, asked + 2);
  world.end("fold#3@1", { consolidated: 2 }).end("fold#4@1", { consolidated: 2 }).end("side#0@1");
  const record = world.record("fold");
  const out = (record["output"] ?? {}) as JsonObject;
  assert.deepEqual([world.view.state === "over" && world.view.verdict, record["status"], out["consolidated"]], ["done", "done", 4]);
});

test("a retry asks only the dead batch of a consolidate step, and the one that answered keeps its times", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
    agent("next", { after: ["fold"] }), agent("side"),
  ], result: "side" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("fan#2", { ok: 2 }).end("fan#3", { ok: 3 });
  assert.deepEqual([...world.atWork].sort(), ["fold#1", "fold#2", "side#0"]);
  world.end("fold#1", { consolidated: 2 }, 20).end("fold#2", "dies", 30).end("side#0", "dies");
  assert.equal(world.view.state === "over" && world.view.verdict, "failed");
  world.tell({ do: "retry" });
  assert.equal(world.view.spend, 50, "the batch that answered was paid for twice");
  assert.deepEqual([...world.atWork].sort(), ["fold#3@1", "side#0@1"], "a batch that answered was asked again");
  const step = world.view.steps.find(({ id }) => id === "fold");
  const kept = (step?.items?.[0] ?? {}) as Readonly<Record<string, unknown>>;
  assert.deepEqual([kept["key"], kept["state"], typeof kept["startedAtMs"], typeof kept["endedAtMs"]], ["fold#1", "done", "number", "number"]);
  const asked = world.sent.filter(({ key }) => key.startsWith("fold#")).at(-1)?.text ?? "";
  assert.match(asked, /## Batch 3 — 2 finished fan-out members \(indices \[2, 3\]\)/u, "a batch that answered was asked again");
});

test("a stopped batch is asked again when the run goes on, and the batches that answered stand", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("fan#2", { ok: 2 }).end("fan#3", { ok: 3 });
  assert.deepEqual(world.atWork, ["fold#1", "fold#2"]);
  world.end("fold#1", { consolidated: 2 }, 20);
  world.tell({ do: "stop" });
  assert.deepEqual(world.atWork, []);
  world.amend(() => {});
  assert.deepEqual(world.atWork, ["fold#3@1"], "the batch the stop ended was not asked again");
  assert.equal(world.view.spend, 20, "the batch that answered was paid for twice");
  world.end("fold#3@1", { consolidated: 2 }, 20);
  assert.equal(world.state("fold"), "done");
  assert.equal(world.view.spend, 40);
  assert.deepEqual((world.record("fold")["output"] as JsonObject)["consolidated"], 4);
});

test("a retry asks a consolidate step for the answers it lost when a step could go no further without them", () => {
  for (const next of [agent("next", { after: ["fold"] }), { id: "next", type: "join", after: ["fold"], keys: { of: "fold.consolidated" } }]) {
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
      agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }), next,
    ], result: "next" });
    for (const at of [0, 1, 2, 3]) world.end(`fan#${String(at)}`, { ok: at });
    world.end("fold#1", { consolidated: 2 }, 20).end("fold#2", "dies", 30);
    assert.deepEqual([world.state("fold"), world.state("next"), world.view.state === "over" && world.view.verdict], ["partial", "failed", "failed"]);
    assert.deepEqual(world.tell({ do: "retry" }), { again: ["fold", "next"], revision: 1 });
    assert.deepEqual([world.atWork, world.view.spend], [["fold#3@1"], 50]);
    world.end("fold#3@1", { consolidated: 2 });
    if (next["type"] === "agent") world.end("next#0@1");
    assert.deepEqual([world.view.state === "over" && world.view.verdict, world.state("fold")], ["done", "done"]);
  }
});

test("a whole retry asks every batch of a consolidate step again", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"] } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
    agent("next", { after: ["fold"] }), agent("side"),
  ], result: "side" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("fan#2", { ok: 2 }).end("fan#3", { ok: 3 });
  world.end("fold#1", { consolidated: 2 }, 20).end("fold#2", "dies", 20).end("side#0", "dies");
  world.tell({ do: "retry", whole: true });
  assert.deepEqual([...world.atWork].sort(), ["fold#1@1", "fold#2@1", "side#0@1"]);
  assert.equal(world.sent.filter(({ key }) => key.startsWith("fan#")).length, 4, "whole ran the items of a fan-out that answered again");
});

test("a retry leaves a consolidate step that is partial, and what was made of it, when nothing was blocked by it", () => {
  const world = new World({ name: "fold", item_concurrency: 1, nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
    agent("report", { after: ["fold"], after_partial: true }),
    agent("redo", { after: ["fold"], after_partial: true, fanout: { goal: "redo {item}", items_from: "fold.missing", quorum: 2 } }),
  ], result: "redo" });
  for (const at of [0, 1, 2, 3]) world.end(`fan#${String(at)}`, { ok: at });
  world.end("fold#1").end("fold#2", "dies").end("fold#3", "dies").end("fold#4");
  const fold = world.record("fold");
  assert.deepEqual((fold["output"] as JsonObject)["missing"], [1, 2]);
  world.end("report#0").end("redo#0", { redid: 1 }).end("redo#1", "dies");
  for (const whole of [false, true]) {
    if (whole) world.end("redo#1@1", "dies");
    assert.deepEqual(world.tell({ do: "retry", whole }), { again: ["redo"], revision: whole ? 2 : 1 });
    assert.deepEqual(world.record("fold"), fold);
    assert.deepEqual(world.atWork, [whole ? "redo#0@2" : "redo#1@1"]);
  }
  world.end("redo#0@2", { redid: 1 }).end("redo#1@2", { redid: 2 });
  const rows = (world.record("redo")["output"] as unknown as { all_results: { item: number; output: JsonValue }[] }).all_results;
  assert.deepEqual(rows.map(({ item, output }) => [item, output]), [[1, { redid: 1 }], [2, { redid: 2 }]]);
  assert.equal(world.view.state === "over" && world.view.verdict, "done");
});

test("a retry that asks a consolidate step for lost answers names what read its earlier result, and starts a list made of that anew", () => {
  const world = new World({ name: "fold", item_concurrency: 1, nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
    agent("report", { after: ["fold"], after_partial: true }), agent("sent", { after: ["report"] }),
    agent("redo", { after: ["fold"], after_partial: true, fanout: { goal: "redo {item}", items_from: "fold.missing", quorum: 2 } }),
    agent("all", { after: ["fold"], after_partial: true, when: "out.fold.consolidated == 4", skip_ok: true }),
    agent("next", { after: ["fold"] }), agent("side"),
  ], result: "next" });
  for (const at of [0, 1, 2, 3]) world.end(`fan#${String(at)}`, { ok: at });
  world.end("fold#1").end("fold#2", "dies").end("fold#3", "dies").end("fold#4");
  world.end("report#0").end("sent#0").end("side#0").end("redo#0", { redid: 1 }).end("redo#1", "dies");
  const receipt = world.tell({ do: "retry" });
  assert.ok("again" in receipt);
  assert.deepEqual([[...receipt.again].sort(), receipt.invalidated], [["all", "fold", "next", "redo"], [{ step: "report", status: "done" }, { step: "sent", status: "done" }]]);
  assert.deepEqual(world.atWork, ["fold#5@1", "fold#6@1"]);
  world.end("fold#5@1").end("fold#6@1", "dies");
  assert.deepEqual([(world.record("fold")["output"] as JsonObject)["missing"], world.atWork], [[2], ["redo#0@1"]]);
  assert.match(world.sent.at(-1)?.text ?? "", /redo 2/u, "an answer to an item of the old list stands for one of the new");
});

test("a retry names under `invalidated` only the steps that read something of the earlier result of a consolidate step", () => {
  const behind = (id: string, more: JsonObject = {}): JsonObject => agent(id, { after: ["fold"], order_only: ["fold"], ...more });
  const reads = [
    agent("report", { after: ["fold"], after_partial: true }), behind("named", { inputs: ["fold.missing"] }), behind("asked", { when: "out.fold.consolidated == 1" }), behind("needs", { requires: { fold: ["missing"] } }),
    behind("list", { fanout: { goal: "redo {item}", items_from: "fold.missing" } }), { id: "joined", type: "join", after: ["fold"], order_only: ["fold"], keys: { of: "fold.consolidated" } },
    { id: "gate", type: "gate", question: "go on?", after: ["fold"], after_partial: true }, agent("afterAll", { after: ["said"] }),
  ];
  const none = [
    behind("waits"), agent("afterWaits", { after: ["waits"] }), { id: "other", type: "join", after: ["fold", "side"], after_partial: true, keys: { of: "side.ok" } }, agent("afterOther", { after: ["other"] }),
    // A timer, a check and a fixed command are given nothing of the step before them.
    { id: "timer", type: "gate", wait: { wait_s: 1 }, after: ["fold"], after_partial: true }, agent("afterTimer", { after: ["timer"] }),
    { id: "check", type: "gate", wait: { until_argv: ["/bin/sh", "-c", "exit 0"] }, after: ["fold"], after_partial: true }, agent("afterCheck", { after: ["check"] }),
    { id: "command", type: "exec", argv: ["/bin/sh", "-c", "exit 0"], after: ["report"] }, agent("afterCommand", { after: ["command"] }),
  ];
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }), agent("side"), ...none, ...reads,
    // It hands on nothing of its own, but the answer of the gate before it goes through it.
    { id: "said", type: "echo", after: ["gate"], output: "said" }, agent("next", { after: ["fold"] }),
  ], result: "next" });
  world.end("fan#0").end("fan#1").end("fold#1").end("fold#2", "dies");
  world.nowMs += 1000;
  world.tell({ do: "answer", gate: "gate", value: "yes" });
  for (let key = world.atWork[0]; key !== undefined; key = world.atWork[0]) world.end(key);
  assert.deepEqual(none.filter(({ id }) => world.state(String(id)) !== "done"), []);
  assert.deepEqual(world.view.steps.filter(({ state }) => state === "failed").map(({ id }) => id), ["next"]);
  const receipt = world.tell({ do: "retry" });
  assert.ok("again" in receipt);
  assert.deepEqual(receipt.invalidated?.map(({ step }) => String(step)).sort(), reads.map(({ id }) => String(id)).sort());
});

test("a retry of a consolidate step whose inputs could not be read asks its batches with them", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("ctx"),
    agent("fold", { after: ["fan", "ctx"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("ctx#0", { rules: "count twice" });
  assert.equal(world.record("fold")["error"], "no item was taken in: inputs: ctx.rules not resolvable");
  world.tell({ do: "retry" });
  assert.deepEqual(world.atWork, ["fold#1@1"]);
  assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without its inputs");
});

test("a retry reads the inputs of a consolidate step once the step they come from has run again", () => {
  for (const caught of [false, true]) {
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
      agent("ctx"),
      agent("fold", { after: ["fan", "ctx"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 2 }, ...(caught ? { on_fail: "skip" } : {}) }),
    ], result: "fold" });
    world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("ctx#0", "dies");
    assert.equal(world.record("fold")[caught ? "caughtError" : "error"], "no item was taken in: inputs: ctx.rules not resolvable");
    assert.deepEqual([...steps(world.tell({ do: "retry" }))].sort(), ["ctx", "fold"]);
    assert.deepEqual(world.atWork, ["ctx#0@1"]);
    world.end("ctx#0@1", { rules: "count twice" });
    assert.deepEqual(world.atWork, ["fold#1@1"]);
    assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without its inputs");
    world.end("fold#1@1");
    assert.equal(world.view.state === "over" && world.view.verdict, "done");
  }
});

test("a consolidate step that starts over waits for a step before it that runs again, and for none that cannot run", () => {
  const graph = { name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    agent("a"), agent("ctx", { after: ["a"] }),
    agent("fold", { after: ["fan", "ctx"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" };
  const runs = new World(graph);
  runs.end("a#0").end("ctx#0", { rules: "count once" }).end("fan#0").end("fan#1").end("fold#1");
  runs.amend((edited) => { goalOf(edited, "ctx", "another"); }, ["fold"]);
  const fold = runs.view.steps.find(({ id }) => id === "fold");
  assert.deepEqual([runs.atWork, fold?.state === "pending" && fold.waitsFor], [["ctx#0@1"], ["ctx"]]);
  runs.end("ctx#0@1", { rules: "count twice" });
  assert.deepEqual(runs.atWork, ["fold#1@1"]);
  assert.match(runs.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without what the edited step says");
  const cannot = new World(graph);
  cannot.end("a#0", "dies").end("fan#0").end("fan#1").end("fold#1");
  cannot.amend((edited) => { goalOf(edited, "fold", "another"); }, ["fold"]);
  assert.deepEqual(cannot.atWork, ["fold#1@1"]);
});

test("a consolidate step that starts over and cannot read its inputs fails in that wake, and not when something else ends", () => {
  const world = new World({ name: "fold", nodes: [
    agent("ctx"), { id: "fan", type: "agent", goal: "do {item}", after: ["ctx"], fanout: { goal: "do {item}", items: ["p"] } }, agent("side"),
    agent("fold", { after: ["fan", "ctx", "more"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 1 } }), agent("more"),
  ], result: "fold" });
  world.end("more#0").end("ctx#0", { rules: "count twice" }).end("fan#0").end("fold#1");
  world.amend((graph) => { goalOf(graph, "more", "another"); Object.assign(graph.nodes.find(({ id }) => id === "fold") ?? {}, { inputs: ["more.rules"] }); }, ["fold"]);
  const { id = "" } = want(world.run).prompts.find(({ key }) => key === "more#0@1") ?? {};
  const next = tell(world.run, [], { rounds: { ...world.rounds, [id]: { state: "ended", turns: spoke(answerFence({ no: 1 })), endedAtMs: world.nowMs } } }, world.host);
  const fold = view(next).steps.find((step) => step.id === "fold");
  assert.deepEqual([want(next).prompts.map(({ key }) => key), fold?.state === "failed" && fold.error], [["side#0"], "no item was taken in: inputs: more.rules not resolvable"]);
});

test("a consolidate step that starts over waits for a step that a caught failure lets run, and for no failure beside it", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    agent("x", { on_fail: "skip" }), agent("z"), agent("mid", { after: ["x", "z"] }), agent("beside", { on_fail: "skip" }), agent("slow"),
    agent("fold", { after: ["fan", "mid"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  world.end("x#0").end("z#0").end("mid#0", { rules: "count once" }).end("fan#0").end("fan#1").end("fold#1").end("beside#0", "dies");
  world.amend((graph) => { goalOf(graph, "fold", "another"); }, ["fold"]);
  assert.deepEqual(world.atWork, ["slow#0", "fold#1@1"], "a failure that no step before it has held it back");
  world.end("fold#1@1").end("slow#0");
  world.amend((graph) => { goalOf(graph, "x", "another"); }, ["mid", "fold"]);
  world.end("x#0@2", "dies");
  assert.deepEqual([world.state("x"), world.atWork], ["skipped", ["mid#0@2"]]);
  world.end("mid#0@2", { rules: "count twice" });
  assert.deepEqual(world.atWork, ["fold#1@2"]);
  assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without what the step before it says");
});

test("a consolidate step that starts over begins once `on_fail` has caught a failure before it, as any other step does", () => {
  const waits = (world: World, id: string): unknown => { const step = world.view.steps.find((one) => one.id === id); return step?.state === "pending" && step.waitsFor; };
  for (const on_fail of ["skip", "fixer"]) for (const reads of ["ctx", "behind"]) {
    const needs = { after: ["fan", reads], inputs: [`${reads}.rules`] };
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
      agent("up"), agent("ctx", { after: ["up"], on_fail }), agent("fixer", { after: ["ctx"] }), agent("behind", { after: ["ctx"] }), agent("slow"),
      agent("fold", { ...needs, consolidate: { from: "fan", batch: 2 } }), agent("plain", needs),
    ], result: "fold" });
    world.end("fan#0").end("fan#1").end("up#0", "dies").end("slow#0", "dies");
    assert.equal(world.record("fold")["error"], `no item was taken in: inputs: ${reads}.rules not resolvable`);
    assert.deepEqual([...steps(world.tell({ do: "retry" }))].sort(), ["fold", "slow", "up"]);
    world.end("up#0@1").end("ctx#0@1", "dies");
    assert.deepEqual([world.atWork, waits(world, "fold"), waits(world, "plain")], [["slow#0@1"], [reads], [reads]], `${on_fail}, ${reads}`);
    world.end("slow#0@1");
    assert.deepEqual([...world.atWork].sort(), [...(on_fail === "fixer" ? ["fixer#0@1"] : []), "fold#1@1", "plain#0@1"], `${on_fail}, ${reads}`);
    for (const key of world.atWork) world.end(key);
    assert.deepEqual([world.state("ctx"), world.state("fold"), world.view.state === "over" && world.view.verdict], ["skipped", "done", "done"]);
  }
  const skipped = new World({ name: "fold", nodes: [
    agent("route"), { id: "fan", type: "agent", goal: "do {item}", after: ["route"], when: "out.route.go == true", skip_ok: true, fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("ctx", { on_fail: "skip" }), agent("slow"), agent("fold", { after: ["fan", "ctx"], consolidate: { from: "fan", batch: 2 } }), agent("plain", { after: ["fan", "ctx"] }),
  ], result: "slow" });
  skipped.end("route#0", { go: false }).end("ctx#0", "dies");
  assert.deepEqual([skipped.atWork, waits(skipped, "fold"), waits(skipped, "plain")], [["slow#0"], ["ctx"], ["ctx"]]);
  skipped.end("slow#0");
  assert.deepEqual([skipped.state("fold"), skipped.view.state === "over" && skipped.view.verdict], ["skipped", "done"]);
});

test("a consolidate step that starts over waits for what a caught failure lets run, also when a step that failed for good is before that one", () => {
  const lost = (id: string, more: JsonObject = {}): JsonObject => agent(id, { after: ["src"], consolidate: { from: "src", batch: 1 }, ...more });
  const src = (id: string): JsonObject => ({ id, type: "agent", goal: "do {item}", retry: { bounded: 0, transient: 0 }, fanout: { goal: "do {item}", items: ["p"] } });
  for (const [what, between, starts] of [
    ["one failure", [lost("mid", { on_fail: "skip" }), agent("late", { after: ["mid", "x"] })], ["late#0@1"]],
    ["two, one behind the other", [lost("first", { on_fail: "skip" }), src("more"), lost("mid", { after: ["more", "first"], consolidate: { from: "more", batch: 1 }, on_fail: "skip" }), agent("late", { after: ["mid", "x"] })], ["late#0@1"]],
    ["a step that is named", [lost("mid", { on_fail: "fixer" }), agent("fixer", { after: ["mid"] }), agent("late", { after: ["fixer", "x"] })], ["fixer#0@1", "late#0@1"]],
  ] as const) {
    const world = new World({ name: "fold", nodes: [
      src("src"), ...between, agent("x"), { ...src("f"), fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
      agent("c", { after: ["f", "late"], consolidate: { from: "f", batch: 2 } }), agent("report", { after: ["c"] }),
    ], result: "report" });
    const goesOn = (): void => { for (let key = world.atWork[0]; key !== undefined; key = world.atWork[0]) world.end(key, key.startsWith("src#") || key.startsWith("more#") ? "dies" : { ok: key }); };
    goesOn();
    assert.deepEqual([world.state("src"), world.state("mid"), world.state("late"), world.state("c")], ["failed", "skipped", "done", "done"], what);
    const sent = world.sent.length;
    world.amend((graph) => { goalOf(graph, what.startsWith("two") ? "first" : "mid", "another"); }, ["first", "mid", "fixer", "late", "c", "report"]);
    goesOn();
    assert.deepEqual(world.sent.slice(sent).map(({ key }) => key), [...starts, "c#1@1", "report#0@1"], what);
  }
});

test("a consolidate step that starts over waits for another one that runs again with its fan-out, whatever failed beside that", () => {
  const fan = (id: string): JsonObject => ({ id, type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] } });
  const world = new World({ name: "fold", nodes: [
    fan("one"), agent("dead"), agent("first", { after: ["one", "dead"], consolidate: { from: "one", batch: 1 } }),
    fan("two"), agent("fold", { after: ["two", "first"], consolidate: { from: "two", batch: 1 } }),
  ], result: "fold" });
  world.end("dead#0", "dies").end("one#0").end("first#1").end("two#0").end("fold#1");
  world.amend((graph) => { goalOf(graph, "one", "another"); }, ["first", "fold"]);
  assert.deepEqual(world.atWork, ["one#0@1"]);
  world.end("one#0@1");
  assert.deepEqual(world.atWork, ["first#1@1"]);
  world.end("first#1@1");
  assert.deepEqual(world.atWork, ["fold#1@1"]);
  assert.match(world.sent.at(-1)?.text ?? "", /"consolidated": 1/u, "the batch was asked without what the step before it says");
});

test("a consolidate step that starts over does not wait for a join that can never come, also when the join has the step that cannot run under `order_only`", () => {
  for (const order_only of [[], ["mid"]]) {
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] } }, agent("a"), agent("b"), agent("mid", { after: ["a"] }),
      { id: "both", type: "join", after: ["b", "mid"], order_only, keys: { of: "b.ok" } }, agent("fold", { after: ["fan", "both"], consolidate: { from: "fan", batch: 1 } }),
    ], result: "fold" });
    for (let key = world.atWork[0]; key !== undefined; key = world.atWork[0]) world.end(key);
    world.amend((graph) => { goalOf(graph, "a", "another"); }, ["mid", "both", "fold"]);
    const waitsFor = (): unknown => world.view.steps.flatMap((step) => step.id === "fold" && step.state === "pending" ? [step.waitsFor] : []);
    assert.deepEqual([world.atWork, waitsFor()], [["a#0@1"], [["both"]]]);
    world.end("a#0@1", "dies");
    assert.deepEqual([world.atWork, waitsFor()], [["fold#1@1"], []], `order_only ${JSON.stringify(order_only)}`);
    world.end("fold#1@1");
    assert.deepEqual([world.state("fold"), world.view.state], ["done", "over"]);
  }
});

test("a consolidate step that starts over waits for a step that its `inputs` name, also when that stands before it only through one that is over or can never come", () => {
  const fan = (more: JsonObject = {}): JsonObject => ({ id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] }, ...more });
  const fold = (after: string[]): JsonObject => agent("fold", { after, inputs: ["rules.ok"], consolidate: { from: "fan", batch: 2 } });
  for (const nodes of [
    [agent("rules"), fan({ after: ["rules"], order_only: ["rules"] }), fold(["fan"])],
    ...[[], ["rules"], ["mid"]].map((order_only) => [
      agent("rules"), agent("mid"), { id: "both", type: "join", after: ["rules", "mid"], order_only, keys: { of: "rules.ok" } }, fan(), fold(["fan", "both"]),
    ]),
  ]) {
    const what = JSON.stringify(nodes);
    const world = new World({ name: "fold", nodes, result: "fold" });
    for (let key = world.atWork[0]; key !== undefined; key = world.atWork[0]) world.end(key, ...(/^(?:rules|mid)#/u.test(key) ? ["dies"] as const : []));
    assert.equal(world.state("fold"), "failed", what);
    world.tell({ do: "retry" });
    if (world.atWork.includes("mid#0@1")) world.end("mid#0@1", "dies");
    const waitsFor = world.view.steps.flatMap((step) => step.id === "fold" && step.state === "pending" ? [step.waitsFor] : []);
    assert.deepEqual([world.atWork, waitsFor], [["rules#0@1"], [["rules"]]], what);
    world.end("rules#0@1", { ok: "count twice" });
    assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, what);
    world.end("fold#1@1");
    assert.equal(world.state("fold"), "done", what);
  }
});

test("a consolidate step that starts over does not wait for a step that its `inputs` name when that can never come", () => {
  const world = new World({ name: "fold", nodes: [
    agent("x"), agent("rules", { after: ["x"] }),
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] }, after: ["rules"], order_only: ["rules"] },
    agent("fold", { after: ["fan"], inputs: ["rules.ok"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "fold" });
  world.end("x#0", "dies");
  world.end("fan#0");
  world.tell({ do: "retry" });
  assert.deepEqual([world.atWork, world.state("fold")], [["x#0@1"], "pending"]);
  world.end("x#0@1", "dies");
  assert.deepEqual([world.state("fold"), world.record("fold")["error"], world.view.state], ["failed", "no item was taken in: inputs: rules.ok not resolvable", "over"]);
});

test("the view names for a consolidate step that starts over only the steps that it waits for", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
    agent("a"), agent("b"), agent("slow"), agent("behind", { after: ["a", "slow"], order_only: ["slow"] }),
    agent("fold", { after: ["fan", "a", "b", "behind"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  const waits = (): unknown => { const step = world.view.steps.find(({ id }) => id === "fold"); return step?.state === "pending" && [...step.waitsFor].sort(); };
  world.end("fan#0").end("fan#1").end("fold#1", "dies").end("a#0", "dies").end("b#0", "dies").end("slow#0", "dies");
  world.tell({ do: "retry", whole: true });
  assert.deepEqual([[...world.atWork].sort(), waits()], [["a#0@1", "b#0@1", "slow#0@1"], ["a", "b", "behind"]]);
  world.end("a#0@1", "dies");
  assert.deepEqual([world.atWork, waits()], [["b#0@1", "slow#0@1"], ["b", "slow"]], "a step that failed for good, or that can never run, is waited for");
  world.end("slow#0@1");
  assert.deepEqual([world.atWork, waits()], [["b#0@1"], ["b"]]);
  world.end("b#0@1");
  assert.deepEqual(world.atWork, ["fold#1@1"]);
});

/** What a fan-out promises, and what becomes of that once it is over. Some of its items have no answer: the quorum or the budget was there first. */
const ENDED: readonly { readonly what: string; readonly fan: JsonObject; readonly budget?: number; readonly since: (world: World) => void }[] = [
  { what: "a file it left that a later step has moved", fan: { effects: [{ file: "out/parts.md" }] }, since: ({ files }) => { delete files["out/parts.md"]; } },
  { what: "a repository that a later step writes in", fan: { repo: "/srv/repo" }, since: ({ dirty }) => { dirty.add("/srv/repo"); } },
  { what: "a budget that refused some of its items", fan: { fanout: { goal: "do {item}", items: ["p", "q", "r", "s", "t"], quorum_mode: "all" } }, budget: 80, since: () => {} },
];

test("what a fan-out came to stands whatever happens to its files, its repository and the budget, and its consolidate step goes on with it", () => {
  for (const { what, fan: more, budget, since } of ENDED) for (const how of ["another step is edited", "its consolidate step is edited", "a lost batch is asked again", "the run is stopped and goes on"]) {
    // A run that a budget has ended starts nothing new, and no retry takes it up.
    if (budget !== undefined && (how === "its consolidate step is edited" || how === "a lost batch is asked again")) continue;
    const where = `${what}, and ${how}`;
    const world = new World({ name: "ended", item_concurrency: 1, ...(budget === undefined ? {} : { budget: { tokens: budget } }), nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s", "t"] }, ...more },
      agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }), agent("side"),
    ], result: "fold" }, { "out/parts.md": "parts" });
    for (let at = 0; world.state("fan") === "running"; at += 1) world.end(`fan#${String(at)}`, { ok: at }, 20);
    const fan = (): JsonValue => ({ record: world.record("fan"), view: world.view.steps.find(({ id }) => id === "fan") as unknown as JsonValue });
    const ended = JSON.stringify(fan());
    const asked = world.atWork.filter((key) => key.startsWith("fold#")).length;
    assert.ok(asked > 0 && ["done", "partial"].includes(world.state("fan")), where);
    since(world);
    if (how === "another step is edited") world.amend((graph) => { goalOf(graph, "side", "another"); });
    else if (how === "its consolidate step is edited") world.amend((graph) => { goalOf(graph, "fold", "another"); });
    else if (how === "the run is stopped and goes on") {
      world.tell({ do: "stop" });
      world.amend(() => {});
    } else {
      for (const key of world.atWork) world.end(key, "dies");
      assert.deepEqual([...steps(world.tell({ do: "retry" }))].sort(), ["fold", "side"], where);
    }
    assert.equal(world.atWork.filter((key) => key.startsWith("fold#")).length, asked, where);
    for (const key of world.atWork) world.end(key);
    assert.equal(JSON.stringify(fan()), ended, where);
    assert.deepEqual([world.state("fold"), world.view.state === "over" && world.view.verdict], ["done", budget === undefined ? "done" : "partial"], where);
  }
});

test("a killed consolidate step stays down when another step is edited, and a retry asks it again", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s", "t", "u"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
    agent("next", { after: ["fold"] }), agent("side"),
  ], result: "next" });
  for (const at of [0, 1, 2, 3]) world.end(`fan#${String(at)}`, { ok: at });
  world.end("fold#1", { consolidated: 2 });
  world.tell({ do: "kill", step: "fold" });
  world.amend((graph) => { goalOf(graph, "side", "another"); });
  world.end("fan#4", { ok: 4 }).end("fan#5", { ok: 5 });
  assert.deepEqual(world.atWork, ["side#0@1"], "a killed step was started again");
  assert.equal(world.state("fold"), "partial");
  world.end("side#0@1");
  assert.deepEqual(steps(world.tell({ do: "retry" })), ["fold", "next"]);
  assert.deepEqual(world.atWork, ["fold#3@2", "fold#4@2"]);
});

test("a consolidate step killed after an edit, or while an item waits for its batch, asks no batch until a retry", () => {
  for (const edited of [true, false]) {
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } },
      agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
    ], result: "fold" });
    world.end("fan#0", { ok: 0 });
    if (edited) world.amend((graph) => { goalOf(graph, "fold", "another"); });
    world.tell({ do: "kill", step: "fold" });
    world.end("fan#1", { ok: 1 });
    assert.deepEqual([world.atWork, world.view.state === "over" && world.view.verdict], [[], "failed"], "a killed step was started");
    world.tell({ do: "retry" });
    assert.equal(world.atWork.length, 1, "a retry did not ask the killed step again");
  }
});

test("a retry of a consolidate step that was killed before it began waits for a step before it that runs again", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] } }, agent("ctx"),
    agent("fold", { after: ["fan", "ctx"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "fold" });
  world.amend((graph) => { goalOf(graph, "fold", "another"); });
  world.tell({ do: "kill", step: "fold" });
  world.end("fan#0").end("ctx#0", "dies");
  assert.deepEqual([...steps(world.tell({ do: "retry" }))].sort(), ["ctx", "fold"]);
  assert.deepEqual(world.atWork, ["ctx#0@2"]);
  world.end("ctx#0@2", { rules: "count twice" });
  assert.deepEqual(world.atWork, ["fold#1@2"]);
  assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without what the step before it says");
});

test("a consolidate step killed with one batch at work and an item that waits for the next asks no batch until a retry", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r", "s"], quorum_mode: "all" } },
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  for (const at of [0, 1, 2]) world.end(`fan#${String(at)}`, { ok: at });
  assert.deepEqual(world.atWork, ["fan#3", "fold#1"]);
  world.tell({ do: "kill", step: "fold" });
  world.end("fan#3", { ok: 3 });
  assert.deepEqual([world.atWork, world.view.state === "over" && world.view.verdict], [[], "failed"]);
  assert.deepEqual(steps(world.tell({ do: "retry" })), ["fold"]);
  for (const key of world.atWork) world.end(key, { consolidated: 2 });
  assert.equal(world.state("fold"), "done");
});

test("an amendment builds a consolidate step whose inputs could not be read again, and reads them", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("ctx"),
    agent("fold", { after: ["fan", "ctx"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  world.end("ctx#0", { rules: "count twice" });
  world.tell({ do: "stop" });
  world.amend(() => {});
  world.end("fan#0@1", { ok: 0 }).end("fan#1@1", { ok: 1 });
  assert.deepEqual(world.atWork, ["fold#1@1"]);
  assert.match(world.sent.at(-1)?.text ?? "", /count twice/u, "the batch was asked without its inputs");
});

test("a run stored by a weef that did not keep why a consolidate step could not read its inputs still says that it could not", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] } }, agent("ctx"),
    agent("fold", { after: ["fan", "ctx"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "fold" });
  const stored = JSON.stringify(world.run).replace('"inputs":"inputs: ctx.rules not resolvable"', '"inputs":""');
  assert.notEqual(stored, JSON.stringify(world.run));
  world.run = JSON.parse(stored) as Run;
  world.end("fan#0");
  assert.equal(world.record("fold")["error"], "no item was taken in: its inputs could not be read");
});

test("an edit of another step leaves the fan-out of a consolidate step that is over as it was", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("ctx"), agent("side"),
    agent("fold", { after: ["fan", "ctx"], inputs: ["ctx.rules"], consolidate: { from: "fan", batch: 2 } }),
  ], result: "fold" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("ctx#0", { rules: "count twice" });
  assert.equal(world.record("fold")["error"], "no item was taken in: inputs: ctx.rules not resolvable");
  const fan = () => world.view.steps.find(({ id }) => id === "fan");
  const before = fan();
  world.nowMs += 60_000;
  world.amend((graph) => { goalOf(graph, "side", "another"); });
  assert.deepEqual(fan(), before);
});

test("an edited consolidate step is asked to fold the answers that its fan-out has", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"] } },
    agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
  ], result: "tally" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("tally#1").end("tally#2", "dies");
  world.amend((graph) => { goalOf(graph, "tally", "another way"); }, ["tally"]);
  assert.deepEqual(world.atWork, ["tally#1@1", "tally#2@1"]);
  world.end("tally#1@1").end("tally#2@1");
  assert.deepEqual([world.state("tally"), (world.record("tally")["output"] as JsonObject)["consolidated"]], ["done", 2]);
});

test("an edited consolidate step asks nobody when its fan-out has failed, and that stays as it ended", () => {
  for (const [caught, beside, fanIs, tallyIs, error] of [
    [{}, [], "failed", "failed", "consolidate source failed: fan-out fan failed"], [{ on_fail: "skip" }, [], "skipped", "skipped", undefined], [{ on_fail: "skip" }, ["ctx"], "skipped", "failed", "nothing to fold: its fan-out fan was skipped"],
  ] as const) {
    const world = new World({ name: "fold", nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q"], quorum: 2 }, ...caught },
      ...beside.map((id) => agent(id)), agent("tally", { after: ["fan", ...beside], consolidate: { from: "fan", batch: 1 } }),
    ], result: "tally" });
    for (const id of beside) world.end(`${id}#0`);
    world.end("fan#0", { ok: 0 }).end("tally#1").end("fan#1", "dies");
    const fan = world.record("fan");
    const comesTo = (): void => {
      assert.deepEqual([world.atWork, world.state("fan"), world.state("tally"), world.record("tally")["error"]], [[], fanIs, tallyIs, error]);
      assert.deepEqual(world.record("fan"), fan);
      assert.equal(world.view.state === "over" && world.view.verdict, tallyIs === "failed" ? "failed" : "done");
    };
    world.amend((graph) => { goalOf(graph, "tally", "another way"); }, ["tally", "fan"]);
    comesTo();
    if (fanIs === "failed" || tallyIs === "skipped") continue;
    assert.deepEqual(steps(world.tell({ do: "retry" })), ["tally"]);
    comesTo();
  }
});

test("a consolidate step that is put behind a fan-out that is over folds its answers", () => {
  const world = new World({ name: "fold", nodes: [
    { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" } }, agent("side"),
  ], result: "side" });
  world.end("fan#0", { ok: 0 }).end("fan#1", { ok: 1 }).end("fan#2", { ok: 2 });
  world.amend((graph) => { graph.nodes.push(agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }) as Record<string, JsonValue>); });
  assert.deepEqual(world.atWork, ["side#0", "tally#1@1", "tally#2@1"]);
  world.end("side#0").end("tally#1@1").end("tally#2@1");
  assert.deepEqual([world.view.state === "over" && world.view.verdict, (world.record("tally")["output"] as JsonObject)["consolidated"]], ["done", 3]);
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
  /** What its agents have used: five tokens a round. */
  used = 0;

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
      // A later round goes on in the same conversation, which has used what the rounds before it did too.
      const inputTokens = 5 * Number(prompt.id.slice(prompt.id.lastIndexOf("/") + 1));
      const turns = spoke(dies(stepOfKey(prompt.key)) ? "no" : answerFence(this.#answer(prompt))).map((turn) => ({ ...turn, inputTokens }));
      this.used += 5;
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
  const met: Record<string, number> = { compared: 0, behind: 0, killed: 0, stopped: 0, amended: 0, retried: 0, discarded: 0, removed: 0, items: 0, answered: 0 };
  for (let seed = SEED; seed < SEED + CASES; seed += 1) for (const goesOn of [false, true]) {
    const made = gauntletCase(seed, 4 + seed % 12);
    const graph = structuredClone(made.graph) as unknown as Doc;
    // Steps that go on over a failure keep what they made of it, so their graphs have no one end to compare with.
    if (graph.nodes.some((node) => ["after_partial", "consolidate", "rework", ...(goesOn ? [] : ["on_fail", "order_only"])].some((key) => key in node) || node["wait"] === "any" || (node["fanout"] as JsonObject | undefined)?.["quorum"] !== undefined)) continue;
    // Else a fan-out starts no more once most of its items have answered, and which ones those are is a matter of order.
    for (const { fanout } of graph.nodes) if (fanout !== undefined) (fanout as Record<string, JsonValue>)["quorum_mode"] = "all";
    const r = rng((seed ^ 0x0c0a_11ed) >>> 0);
    // A step that runs behind a failure and is caught has both of these, and a drawn graph has one of them at most.
    if (goesOn) for (const node of graph.nodes) if (node["type"] === "agent" && Array.isArray(node["after"]) && r.chance(0.35)) Object.assign(node, { order_only: [r.pick(node["after"])], on_fail: "skip" });
    const tape = (made.tape as { agents?: Played["tape"] }).agents ?? {};
    const where = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`;
    try {
      const played = new Played(graph, tape, r);
      const doomed = new Set(graph.nodes.filter(() => r.chance(goesOn ? 0.4 : 0.2)).map(idOf));
      const dies = (step: string): boolean => doomed.has(step);
      for (let acts = 0; acts < 40; acts += 1) {
        if (!played.over) played.step(dies);
        if (!r.chance(0.2)) continue;
        const now = structuredClone(played.run.launch.graph) as unknown as Doc;
        const what = r.int(5);
        if (what === 0 && !("refused" in played.tell({ do: "kill", step: idOf(r.pick(now.nodes)) }))) count("killed");
        if (what === 1 && r.chance(0.3) && !("refused" in played.tell({ do: "stop" }))) count("stopped");
        if (what === 2) {
          const caught = Object.entries(played.run.wave.records).flatMap(([id, record]) => record?.status === "skipped" && record.spend !== undefined ? [id] : []);
          const receipt = played.tell({ do: "retry" });
          if ("again" in receipt) {
            count("retried");
            if (receipt.again.some((id) => caught.includes(id))) count("behind");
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
        assert.equal(view(played.run).spend ?? 0, played.used, "the run does not count what its agents have used");
        const verdict = played.run.ended?.verdict;
        if (verdict === "stopped") amend(played, structuredClone(played.run.launch.graph) as unknown as Doc, undefined);
        else if (verdict !== "failed" || tries > 1 || "refused" in played.tell({ do: "retry" })) break;
      }
      if (goesOn) continue;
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
