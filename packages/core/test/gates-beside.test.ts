import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answer, next, spoke, want } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";
import { hostAtMs, simulate, typedGraph, type MemoryStore, type Script } from "./support/simulate.ts";

const run = (nodes: readonly JsonObject[], script: Script): { readonly trace: JsonObject; readonly tookS: number } => {
  const { trace, clockMs } = simulate({ name: "gates", ...typedGraph({ name: "gates", nodes: [...nodes] }), script, trace: {} }, 0);
  return { trace: trace as JsonObject, tookS: clockMs / 1000 };
};
const row = (trace: JsonObject, id: string): JsonObject => (trace["nodes"] as JsonObject)[id] as JsonObject;
const timer = (id: string, waitS: number): JsonObject => ({ id, type: "gate", wait: { wait_s: waitS } });
const question = (id: string): JsonObject => ({ id, type: "gate", question: `${id}?`, options: ["ok", "no"] });

test("a timer runs beside an agent", () => {
  const { trace, tookS } = run([
    { id: "work", type: "agent", goal: "g" }, timer("soon", 2),
    { id: "first", type: "join", wait: "any", after: ["soon", "work"], keys: { soon: "soon.answer", work: "work.n" } },
  ], { agents: { work: { answer: { n: 1 }, sleep_before: 6 } } });
  assert.deepEqual([row(trace, "first")["output"], tookS], [{ soon: "timer" }, 6]);
});

test("timers run beside each other, and take no agent's seat", () => {
  const { trace, tookS } = run([timer("a", 3), timer("b", 3), timer("c", 3), { id: "work", type: "agent", goal: "g" }],
    { concurrency: 1, agents: { work: { answer: { n: 1 }, sleep_before: 3 } } });
  assert.deepEqual([trace["verdict"], tookS], ["done", 3]);
});

test("an agent that is ready later still finds its seat while gates are open", () => {
  const { tookS } = run([timer("long", 9), timer("short", 1), { id: "work", type: "agent", goal: "g", after: ["short"] }],
    { concurrency: 1, agents: { work: { answer: { n: 1 }, sleep_before: 2 } } });
  assert.equal(tookS, 9);
});

test("a question that nobody answers stops neither a timer nor another question", () => {
  const { trace } = run([question("open"), timer("soon", 1), question("told"), { id: "next", type: "echo", after: ["told"], output: 1 }], { gates: { told: "ok" } });
  assert.equal(trace["verdict"], "held");
  assert.deepEqual(["open", "soon", "told", "next"].map((id) => row(trace, id)["status"]), ["pending", "done", "done", "done"]);
});

test("a question beside an agent is asked at once, and its answer starts what waits for it while that agent works", () => {
  const launch = runLaunch({ graph: { name: "beside", nodes: [{ id: "work", type: "agent", goal: "g" }, question("ask"), { id: "behind", type: "agent", goal: "g", after: ["ask"] }] } },
    { model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 2, maxItemConcurrency: 1 } });
  const atWork = (run: Parameters<typeof want>[0]) => ({ agents: want(run).prompts.map(({ key }) => key), asks: want(run).gates.map(({ id }) => id), held: want(run).held });
  const opened = openLaunch(launch, "/run", hostAtMs(0));
  assert.deepEqual(atWork(opened), { agents: ["work#0"], asks: ["ask"], held: false });
  const answered = answer(opened, "ask", "ok");
  assert.ok("run" in answered);
  const running = { "work#0/1": { state: "running", turns: [] } } as const;
  const after = next(answered.run, { rounds: running }, hostAtMs(1000));
  assert.deepEqual(atWork(after), { agents: ["work#0", "behind#0"], asks: [], held: false });
  // With no answer the run is held once its agents are done.
  const done = next(opened, { rounds: { "work#0/1": { state: "ended", endedAtMs: 1000, turns: spoke(answerFence({ n: 1 })) } } }, hostAtMs(1000));
  assert.deepEqual(atWork(done), { agents: [], asks: ["ask"], held: true });
});

test("a question beside an agent takes its default when its own time is up", () => {
  const { trace, tookS } = run([
    { id: "work", type: "agent", goal: "g" }, { ...question("ask"), hold_timeout: 2, default_option: "no" },
    { id: "first", type: "join", wait: "any", after: ["ask", "work"], keys: { ask: "ask.answer", work: "work.n" } },
  ], { agents: { work: { answer: { n: 1 }, sleep_before: 6 } } });
  assert.deepEqual([row(trace, "first")["output"], row(trace, "ask")["status"], tookS], [{ ask: "no" }, "done", 6]);
});

test("a check runs beside an agent, and what waits for it starts at once", () => {
  const { trace, tookS } = run([
    { id: "work", type: "agent", goal: "g" }, { id: "check", type: "gate", wait: { until_argv: ["true"] } },
    { id: "next", type: "agent", goal: "g", after: ["check"] },
  ], { concurrency: 2, agents: { work: { answer: { n: 1 }, sleep_before: 6 }, next: { answer: { n: 2 }, sleep_before: 6 } } });
  assert.deepEqual([trace["verdict"], tookS], ["done", 6]);
});

test("a run that is aborted while a timer opens still decides every step in that wake", () => {
  const firsts: Record<string, number> = {};
  const store: MemoryStore = { children: [], onCommit: (_, { records }, nowMs) => { for (const id of Object.keys(records)) firsts[id] ??= nowMs / 1000; } };
  const nodes = [
    { id: "seed", type: "agent", goal: "g" }, { ...timer("long", 9), after: ["seed"] },
    { id: "passed", type: "agent", goal: "g", after: ["seed"], when: "out.seed.n == 2", on_skip: "pass" },
    { id: "empty", type: "agent", after: ["seed"], fanout: { goal: "{item}", items_from: "seed.items" } },
    { id: "behind", type: "echo", output: 1, after: ["passed"] }, { ...timer("later", 1), after: ["behind"] },
  ];
  const { trace } = simulate({ name: "gates", ...typedGraph({ name: "gates", nodes }), script: { agents: { seed: { answer: { items: [], n: 1 } } } }, trace: {} }, 0, store);
  assert.deepEqual([trace["runner_exit"], firsts], ["aborted by empty", { seed: 0, passed: 0, empty: 0, behind: 0, later: 1, long: 9 }]);
});

for (const [kind, gate] of [["timer", timer("gate", 1)], ["question", question("gate")]] as const) {
  test(`a ${kind} behind an agent that is skipped goes with it, and owes no reason of its own`, () => {
    const { trace } = run([
      { id: "seed", type: "agent", goal: "g" },
      { id: "fix", type: "agent", goal: "g", after: ["seed"], when: "out.seed.ok == false", skip_ok: true },
      { ...gate, after: ["fix"], when: "out.fix.ok == true" },
      { id: "tail", type: "agent", goal: "g", after: ["seed", "gate"] },
    ], { agents: { seed: { answer: { ok: true } }, tail: { answer: { n: 1 } } } });
    assert.deepEqual([trace["verdict"], row(trace, "gate")["status"], row(trace, "gate")["output"]], ["done", "skipped", { skipped: "all deps pruned" }]);
  });
}

test("a timer that a driver looks at late says the whole seconds it waited", () => {
  const launch = runLaunch({ graph: { name: "late", nodes: [timer("t", 1)] } },
    { model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } });
  const { records } = want(next(openLaunch(launch, "/run", hostAtMs(0)), { rounds: {} }, hostAtMs(2_700)));
  assert.equal((records as Readonly<Record<string, { readonly output?: JsonObject }>>)["t"]?.output?.["waited_s"], 2);
});
