import assert from "node:assert/strict";
import test from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { answerFence } from "../src/engine/answer.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { validate } from "../src/grammar/validate.ts";
import { detail, hostEnv, open, spoke, tell, trace, view, want, type Command, type Host, type Receipt, type Round, type Run, type StepView, type View } from "../src/index.ts";
import { gauntletCase, rng } from "./support/gen.ts";
import { simulate, typedGraph, type MemoryStore, type Script, type TapeEntry, NO_FILES } from "./support/simulate.ts";

type Built = { [key: string]: JsonValue };
const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261227");
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? 3000 : 250));
const ENV = corpusEnv({ argvStableRoots: ["/srv/wf-stable"] });

type Lived = { readonly graph: JsonObject; readonly saved: readonly Run[]; readonly children: MemoryStore["children"] };

/** Every document a run is stored as, until it is over or held. */
function lived(graph: JsonObject, script: Script): Lived {
  const saved: Run[] = [];
  const store: MemoryStore = { children: [], onCommit: (side) => { if (side === "after") saved.push(structuredClone(store.run as Run)); } };
  simulate({ name: String(graph["name"]), ...typedGraph(graph), script, trace: {} }, undefined, store);
  return { graph, saved, children: store.children };
}

/** A generated graph with some of its agents dying, and some of its steps silent. */
function generated(seed: number): Lived | undefined {
  const made = gauntletCase(seed, 4 + seed % 14);
  const r = rng((seed ^ 0x51de_ca5e) >>> 0);
  const graph = structuredClone(made.graph) as Built;
  for (const node of graph["nodes"] as Built[]) {
    delete node["rework"];
    if (node["type"] !== "echo" && node["type"] !== "join" && r.chance(0.15)) node["wake_tier"] = "silent";
  }
  const tape = structuredClone(made.tape) as Script;
  const agents = Object.fromEntries(Object.entries(tape.agents ?? {}).map(([key, entry]): [string, TapeEntry] =>
    [key, r.chance(0.2) ? { exit: 1, reply: "died: signal", ...(entry.sleep_before === undefined ? {} : { sleep_before: entry.sleep_before }) } : entry]));
  const door = validate(graph as JsonObject, ENV);
  return door.ok ? lived(graph as JsonObject, { ...tape, agents, concurrency: 1 + r.int(3), item_concurrency: 2 }) : undefined;
}

const listOf = (node: Built, key: string): readonly string[] => (node[key] ?? []) as string[];
const isOver = ({ state }: { readonly state: string }): boolean => state !== "pending" && state !== "running" && state !== "asking";
const unitsOf = (steps: readonly StepView[]) => [...steps.filter(({ key }) => key !== undefined).map((step) => ({ ...step, key: step.key as string })), ...steps.flatMap(({ items = [] }) => items)];

test("at every document of a run the view agrees with what the run wants, how it ends and what its children did", () => {
  const met = { running: 0, asking: 0, failure: 0, question: 0, silent: 0, batches: 0, freed: 0 };
  let ran = 0;
  for (let seed = SEED; seed < SEED + CASES; seed += 1) {
    const life = generated(seed);
    if (life === undefined) continue;
    ran += 1;
    judge(life, `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`, met);
  }
  assert.ok(ran > CASES * 0.9, `only ${String(ran)} of ${String(CASES)} graphs ran`);
  if (CASES >= 250) for (const [what, times] of Object.entries(met)) assert.ok(times > 0, `no run ever had: ${what}`);
});

function judge({ graph, saved, children }: Lived, seed: string, met: Record<"running" | "asking" | "failure" | "question" | "silent" | "batches" | "freed", number>): void {
  const nodes = new Map((graph["nodes"] as Built[]).map((node) => [String(node["id"]), node]));
  /** The ids of the notices that were there and are gone. */
  const gone = new Set<string>();
  let there: ReadonlyMap<string, string> = new Map();
  let before: View | undefined;
  saved.forEach((run, at) => {
    const where = `${seed}, document ${String(at)}`;
    const now = view(run);
    const wanted = want(run);
    const byId = new Map(now.steps.map((step) => [String(step.id), step]));
    const stateOf = (id: string): string => byId.get(id)?.state ?? "missing";
    const units = unitsOf(now.steps);
    assert.equal(JSON.stringify(view(JSON.parse(JSON.stringify(run)) as Run)), JSON.stringify(now), `${where}: a stored run looks another way`);
    assert.deepEqual(now.steps.map(({ id }) => id), [...nodes.keys()], `${where}: the steps are not the graph's`);

    const running = units.filter(({ state }) => state === "running").map(({ key }) => key);
    const prompts = [...wanted.prompts, ...wanted.waiting].map(({ key }) => key);
    assert.deepEqual(running.sort(), prompts.sort(), `${where}: the agents at work`);
    const asked = now.steps.filter(({ state }) => state === "asking").map(({ id }) => id);
    assert.deepEqual(asked, now.steps.map(({ id }) => id).filter((id) => wanted.gates.some((gate) => gate.id === id && gate.wait === undefined)), `${where}: the questions`);
    assert.equal(now.state, wanted.result !== undefined ? "over" : wanted.held ? "held" : "running", where);
    met.running += running.length;
    met.asking += asked.length;
    met.batches += now.steps.filter(({ id, items = [] }) => nodes.get(id)?.["consolidate"] !== undefined && items.length > 0).length;

    const isDead = (id: string): boolean => stateOf(id) === "failed" || (stateOf(id) === "pending" && hardOf(nodes.get(id) as Built).some(isDead));
    for (const step of now.steps) {
      const node = nodes.get(step.id) as Built;
      if (step.onExit === true) continue;
      const source = (node["consolidate"] as Built | undefined)?.["from"];
      const needs = source === undefined ? listOf(node, "after") : [String(source)];
      const open = needs.filter((id) => !isOver(byId.get(id) as StepView));
      const owed = open.filter((id) => !(listOf(node, "order_only").includes(id) && isDead(id)));
      if (step.state === "pending") {
        assert.deepEqual(owed.filter((id) => !step.waitsFor.some((one) => one === id)), [], `${where}: ${step.id} does not say what it waits for`);
        for (const id of step.waitsFor) assert.ok(needs.includes(id), `${where}: ${step.id} waits for ${id}, which it does not name`);
      } else if ((step.state === "running" || step.state === "asking") && node["wait"] !== "any") {
        // The batches of a consolidate step run beside its fan-out, on the items that are over.
        const batched = source !== undefined && byId.get(String(source))?.items?.some(isOver) === true;
        const early = batched ? [] : owed;
        assert.deepEqual(early, [], `${where}: ${step.id} is at work before these are over`);
        const was = before?.steps.find(({ id }) => id === step.id);
        if (was?.state === "pending" && was.waitsFor.length > 0) met.freed += 1;
      }
    }

    for (const was of before?.steps ?? []) {
      if (!isOver(was) || stateOf(was.id) === was.state) continue;
      assert.deepEqual([was.state, stateOf(was.id), typeof nodes.get(was.id)?.["on_fail"]], ["failed", "skipped", "string"], `${where}: ${was.id} was over`);
    }
    for (const step of now.steps) assert.ok(!isOver(step) || ("endedAtMs" in step && step.endedAtMs !== undefined), `${where}: ${step.id} is over and has no end`);
    for (const unit of [...now.steps, ...units]) {
      if (unit.state === "pending") continue;
      // An item that was refused or cancelled before it started has no times.
      if ("endedAtMs" in unit) assert.equal(unit.endedAtMs === undefined, unit.startedAtMs === undefined && !("type" in unit), `${where}: ${JSON.stringify(unit)} has half its times`);
      if ("endedAtMs" in unit) assert.ok((unit.startedAtMs ?? 0) <= (unit.endedAtMs ?? Infinity), `${where}: ${JSON.stringify(unit)} ends before it starts`);
    }

    const failed = now.steps.filter(({ state }) => state === "failed");
    const silent = (id: string): boolean => (nodes.get(id)?.["wake_tier"] ?? graph["wake_tier"]) === "silent";
    const broughtDown = (step: StepView, node: Built): boolean => {
      if (node["type"] === "join" && step.state === "failed" && "error" in step && step.error?.startsWith("join parent failed:")) return true;
      return listOf(node, "after").some((dep) => stateOf(dep) === "failed" && !listOf(node, "order_only").includes(dep));
    };
    const roots = failed.filter((step) => {
      const node = nodes.get(step.id) as Built;
      return [undefined, "abort"].includes(node["on_fail"] as string | undefined) && !broughtDown(step, node);
    }).map(({ id }) => id);
    const due = now.state === "over" ? ["end "] : [...asked.map((id) => `question ${id}`), ...roots.map((id) => `failure ${id}`)].filter((row) => !silent(row.split(" ")[1] as string));
    const told = now.notices.map((notice) => `${notice.kind} ${"step" in notice ? notice.step : ""}`);
    assert.deepEqual([...told].sort(), due.sort(), `${where}: the notices`);
    met.failure += told.filter((row) => row.startsWith("failure")).length;
    met.question += told.filter((row) => row.startsWith("question")).length;
    met.silent += [...asked, ...roots].filter(silent).length;
    const ids = new Map(now.notices.map(({ id }, row) => [id, told[row] as string]));
    assert.equal(ids.size, now.notices.length, `${where}: two notices have one id`);
    for (const [id, what] of ids) {
      assert.ok(!gone.has(id), `${where}: the notice ${id} came back`);
      for (const [other, was] of there) assert.ok(was !== what || other === id, `${where}: the notice of ${what} went from ${other} to ${id}`);
    }
    for (const id of there.keys()) if (!ids.has(id)) gone.add(id);
    there = ids;
    before = now;

    const shown = trace(run);
    if (shown === undefined) return;
    if (now.state === "over") assert.deepEqual([now.verdict, now.why], [shown["verdict"], shown["runner_exit"]], where);
    for (const step of now.steps) {
      const row: Built | undefined = (shown["nodes"] as Readonly<Record<string, Built>>)[step.id];
      assert.equal(isOver(step) ? step.state : "pending", row?.["status"], `${where}: ${step.id} and its trace`);
    }
  });

  // The instants are the children's own, however late the run looked.
  const last = before as View | undefined;
  for (const { key, end, killed, speech } of children) {
    const unit = unitsOf(last?.steps ?? []).find((one) => one.key === key);
    if (killed === true || end === undefined || unit === undefined || !("endedAtMs" in unit) || unit.attempts !== 1) continue;
    assert.deepEqual([unit.startedAtMs, unit.endedAtMs], [speech.sentMs, end.endedAtMs], `${seed}: when ${key} ran`);
  }
}

/** What a step needs to have run, and not only to be over. */
const hardOf = (node: Built): readonly string[] => listOf(node, "after").filter((id) => !listOf(node, "order_only").includes(id));

const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "work", ...more });
const DIES: TapeEntry = { exit: 1, reply: "died: signal" };
const SAYS: TapeEntry = { answer: { ok: true } };
/** The steps a run was ever told to have failed, before its end. */
const failuresTold = ({ saved }: Lived): readonly string[] =>
  [...new Set(saved.flatMap((run) => view(run).notices.flatMap((notice) => notice.kind === "failure" ? [String(notice.step)] : [])))];
const SLOW = agent("slow");
const SLOWLY: TapeEntry = { ...SAYS, sleep_before: 30 };

test("a failure is told where it began, and not where the graph says what then", () => {
  const { saved } = lived({ name: "fails", nodes: [
    SLOW, agent("first"), agent("caught", { on_fail: "skip" }), agent("silent", { wake_tier: "silent" }),
    { id: "both", type: "join", after: ["first"], keys: { it: "first" } },
    agent("later", { after: ["first"], order_only: ["first"] }),
  ] }, { concurrency: 5, agents: { "*": DIES, slow: SLOWLY } });
  assert.deepEqual([...failuresTold({ saved } as Lived)].sort(), ["first", "later"], "a step that only comes after a failure has one of its own");
});

test("a terminal join folds under the parent that failed it, also when it only orders after that parent", () => {
  const join = (id: string, parent: string, more: JsonObject = {}): JsonObject =>
    ({ id, type: "join", after: [parent], keys: { n: `${parent}.n` }, ...more });
  const { saved } = lived({ name: "join-fails", nodes: [
    SLOW, agent("hard"), join("onHard", "hard"),
    agent("ordered"), join("onOrdered", "ordered", { order_only: ["ordered"] }),
    agent("quiet", { wake_tier: "silent" }), join("onQuiet", "quiet", { order_only: ["quiet"] }),
    agent("gone", { wake_tier: "silent" }), agent("ok"),
    { id: "anyMissing", type: "join", after: ["gone", "ok"], order_only: ["gone"], wait: "any", keys: { n: "ok.missing" } },
    agent("later", { after: ["hard"], order_only: ["hard"] }),
    agent("broken", { wake_tier: "silent" }), agent("half"),
    { id: "held", type: "join", after: ["broken", "half"], order_only: ["broken"], keys: { n: "half.n" } },
  ] }, { concurrency: 14, agents: { "*": DIES, slow: SLOWLY, ok: SAYS, half: { answer: { n: 1 }, exit: 1, stderr: "cut" } } });
  const live = saved.find((run) => {
    const now = view(run);
    const done = new Set(now.steps.filter(({ state }) => state === "failed").map(({ id }) => String(id)));
    return now.state === "running" && ["onHard", "onOrdered", "anyMissing", "later", "held"].every((id) => done.has(id));
  });
  assert.ok(live !== undefined, "the joins failed while the run was live");
  assert.deepEqual(view(live).notices.map((notice) => `${notice.kind} ${notice.kind === "end" ? "" : notice.step}`).sort(),
    ["failure anyMissing", "failure hard", "failure held", "failure later", "failure ordered"]);
  assert.deepEqual([...failuresTold({ saved } as Lived)].sort(), ["anyMissing", "hard", "held", "later", "ordered"]);
});

test("a step the budget refuses is no failure to hear of: the run ends on it", () => {
  const life = lived({ name: "spent", budget: { tokens: 500 }, nodes: [SLOW, agent("one"), agent("two", { after: ["one"] })] },
    { concurrency: 2, agents: { "*": { ...SAYS, spend_tokens: 900 }, slow: SLOWLY } });
  assert.ok(life.saved.some((run) => view(run).state === "running" && view(run).steps.some(({ id, state }) => id === "two" && state === "failed")), "the run was over at once");
  assert.deepEqual(failuresTold(life), []);
  const last = view(life.saved.at(-1) as Run);
  assert.deepEqual([last.state, "verdict" in last && last.verdict, last.notices.map(({ kind }) => kind)], ["over", "partial", ["end"]]);
});

test("detail has a step as it was launched, with the items of an open fan-out, and nothing for a step that is not there", () => {
  const fan = agent("fan", { fanout: { goal: "do {item}", items: ["x", "y"], quorum_mode: "all" } });
  const { saved } = lived({ name: "fans", nodes: [fan] }, { concurrency: 2, item_concurrency: 1, agents: { "*": SAYS } });
  const half = saved.find((run) => view(run).steps[0]?.items?.some(isOver) === true && view(run).state === "running") as Run;
  const open = detail(half, "fan");
  assert.ok(open !== undefined);
  assert.deepEqual((open.definition["fanout"] as JsonObject)["items"], ["x", "y"]);
  assert.deepEqual(open.items?.map(({ item, record }) => [item, record?.status, record?.output]), [["x", "done", { ok: true }], ["y", undefined, undefined]]);
  assert.equal(open.record, undefined);
  const over = detail(saved.at(-1) as Run, "fan");
  assert.ok(over?.record !== undefined);
  assert.equal(over.items, undefined);
  assert.equal(((over.record["output"] as JsonObject)["all_results"] as JsonValue[]).length, 2);
  assert.equal(detail(half, "none"), undefined);
});

/** A run moved by hand: an agent ends with what it says and what it metered. */
class Ledger {
  run: Run;
  nowMs = 1_000_000;
  readonly #rounds: Record<string, Round> = {};
  #commands = 0;

  constructor(graph: JsonObject) {
    // The run dir is a name only: nothing is written below it.
    const door = open(graph, { env: hostEnv(), runDir: "/tmp/weef-view", model: { provider: "test", modelId: "test" } }, this.host);
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    this.run = door.run;
    this.#settle();
  }

  get host(): Host { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }
  get view(): View { return view(this.run); }

  /** Ends the round that runs under that key: with an answer, or with a death, and the tokens it used. */
  end(key: string, how: JsonValue | "dies", tokens: number): this {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined, `${key} is not at work, but ${want(this.run).prompts.map((one) => one.key).join(" ")}`);
    this.#rounds[prompt.id] = how === "dies"
      ? { state: "ended", turns: spoke("no").map((turn) => ({ ...turn, inputTokens: tokens })), endedAtMs: this.nowMs, death: { kind: "exit", code: 1, capture: "it broke" } }
      : { state: "ended", turns: spoke(answerFence(how)).map((turn) => ({ ...turn, inputTokens: tokens })), endedAtMs: this.nowMs };
    this.#settle();
    return this;
  }

  /** What an agent still at work has used by now. */
  says(key: string, tokens: number): void {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined, `${key} is not at work`);
    this.#rounds[prompt.id] = { state: "running", turns: spoke("so far").map((turn) => ({ ...turn, inputTokens: tokens })) };
  }

  tell(command: Omit<Command, "id">): Receipt {
    this.#commands += 1;
    const whole = { ...command, id: `c${String(this.#commands)}` } as Command;
    this.#settle([whole]);
    return this.run.receipts?.[whole.id] as Receipt;
  }

  #settle(commands: readonly Command[] = []): void {
    let told = commands;
    for (let wakes = 0; ; wakes += 1) {
      assert.ok(wakes < 100, "the run never settles");
      for (const prompt of want(this.run).prompts) this.#rounds[prompt.id] ??= { state: "running", turns: [] };
      const before = JSON.stringify(this.run);
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(this.run, told, { rounds: this.#rounds }, this.host))) as Run;
      told = [];
      if (JSON.stringify(this.run) === before) return;
    }
  }
}

const spendOfSteps = (seen: View): readonly (readonly [string, number | undefined])[] => seen.steps.map((step) => [String(step.id), step.spend]);
const agentWith = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: `do ${id}`, ...more });

test("the view of a step has all of its lives, the run their sum, and both are what the run's budget counts", () => {
  const world = new Ledger({ name: "lives", nodes: [agentWith("a"), agentWith("b", { after: ["a"] }), agentWith("c", { after: ["b"] })], budget: { tokens: 10_000 } });
  world.end("a#0", { n: 1 }, 100).end("b#0", "dies", 1800);
  assert.equal(world.view.state === "over" && world.view.verdict, "failed");
  assert.equal("refused" in world.tell({ do: "retry" }) ? "refused" : "taken", "taken");
  world.end("b#0@1", { n: 2 }, 100).end("c#0@1", { ok: true }, 0);
  const seen = world.view;
  assert.equal(seen.state === "over" && seen.verdict, "done");
  assert.deepEqual(spendOfSteps(seen), [["a", 100], ["b", 1900], ["c", undefined]]);
  assert.equal(seen.spend, 2000);
  // What the budget holds for b is what the view shows: its record, and the life the retry forgot.
  assert.deepEqual([world.run.wave.records["b" as never]?.["spend"], world.run.wave.paid?.["b" as never]], [100, { spend: 1800, attempts: 1 }]);
});

test("a stopped agent keeps what it used, in its step and in the run, and a run that metered nothing has no sum", () => {
  const world = new Ledger({ name: "stopped", nodes: [agentWith("a"), agentWith("b", { after: ["a"] })] });
  world.says("a#0", 40);
  world.tell({ do: "stop" });
  assert.deepEqual([world.view.state === "over" && world.view.verdict, spendOfSteps(world.view), world.view.spend], ["stopped", [["a", 40], ["b", undefined]], 40]);

  const quiet = new Ledger({ name: "quiet", nodes: [agentWith("a")] });
  quiet.end("a#0", { ok: true }, 0);
  assert.deepEqual(["spend" in quiet.view, quiet.view.steps[0] !== undefined && "spend" in quiet.view.steps[0]], [false, false], "a run that metered nothing printed a sum");
});
