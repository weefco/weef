import assert from "node:assert/strict";
import test from "node:test";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answer, drive, next, view, want, type Run } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { hostAtS } from "./support/simulate.ts";

function opened(nodes: JsonObject[], atS = 0): Run {
  const launch = runLaunch({ graph: { name: "time", nodes } }, { model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } });
  return openLaunch(launch, "/run", hostAtS(atS));
}

const recordOf = (run: Run, id: string): JsonObject => {
  const { records } = want(run);
  return (records as unknown as Record<string, JsonObject>)[id] ?? assert.fail(`the gate ${id} is still open`);
};

test("a check gate whose check is not due before its time is up ends at its time and runs no check", () => {
  let run = opened([{ id: "g", type: "gate", wait: { until_argv: ["true"], wait_s: 5, timeout_s: 2 } }]);
  assert.deepEqual(want(run).probes, [], "a gate still inside its `wait_s` asks for no check");
  assert.equal(want(run).wakeAtMs, 2000, "it wakes no later than the time it was given");
  run = next(run, { rounds: {} }, hostAtS(2));
  const { status, error, output } = recordOf(run, "g");
  assert.deepEqual([status, error], ["failed", "wait: timed out after 2s (check, attempt 0)"]);
  assert.deepEqual([(output as JsonObject)["attempt"], (output as JsonObject)["last_exit"]], [0, null]);
});

test("a timer gate an older run stored with a timeout at or below its wait releases at its wait", () => {
  let run = opened([{ id: "g", type: "gate", wait: { wait_s: 5, timeout_s: 2 } }]);
  assert.equal(want(run).wakeAtMs, 5000);
  assert.equal((want(run).records as unknown as Record<string, unknown>)["g"], undefined);
  run = next(run, { rounds: {} }, hostAtS(5));
  const { status, output } = recordOf(run, "g");
  assert.deepEqual([status, (output as JsonObject)["answer"], (output as JsonObject)["waited_s"]], ["done", "timer", 5]);
});

test("a lone hold with no default shows no due instant, and only an answer moves it", async () => {
  const nodes = [
    { id: "go", type: "gate", question: "Ship?", options: ["yes", "no"], hold_timeout: 1 },
    { id: "e", type: "echo", output: { ok: true }, after: ["go"] },
  ];
  let nowS = 0;
  let stored: Run | undefined;
  await drive({
    now: () => nowS * 1000,
    load: () => stored,
    save: (run) => { stored = run; },
    send: () => assert.fail("the graph has no agent"),
    probe: () => assert.fail("the gate runs no check"),
    files: { read: () => undefined, count: () => 0, answer: () => undefined, fill: () => {} },
  }, () => opened(nodes));
  const stepAt = (run: Run | undefined) => view(run ?? assert.fail("the run was never stored")).steps.find((one) => one.id === "go");
  const asked = stepAt(stored);
  assert.ok(asked?.state === "asking", `the hold asks: ${JSON.stringify(asked)}`);
  assert.equal(asked.dueAtMs, undefined, "nothing of its own moves this hold, even while its window is ahead");
  nowS = 2.6;
  assert.equal(want(stored as Run).held, true);
  const expired = next(stored as Run, { rounds: {} }, hostAtS(2.6));
  const past = stepAt(expired);
  assert.ok(past?.state === "asking", `and past its window it goes on asking: ${JSON.stringify(past)}`);
  assert.equal(past.dueAtMs, undefined, "nobody will move this hold by itself");
  const answered = answer(expired, "go", "yes");
  assert.ok("run" in answered);
  assert.equal(recordOf(next(answered.run, { rounds: {} }, hostAtS(2.6)), "go")["status"], "done");
});

test("a hold that a default option releases shows when its window lapses", () => {
  const nodes = [{ id: "go", type: "gate", question: "Ship?", options: ["yes", "no"], hold_timeout: 1, default_option: "no" }];
  const step = view(opened(nodes)).steps.find((one) => one.id === "go");
  assert.ok(step?.state === "asking" && step.dueAtMs === 1000, `a default will move this hold at its window's end: ${JSON.stringify(step)}`);
  const { status, output } = recordOf(next(opened(nodes), { rounds: {} }, hostAtS(2)), "go");
  assert.deepEqual([status, (output as JsonObject)["answer"]], ["done", "no"]);
});

test("a wait that a clock set back made negative says it waited nothing, not under nothing", () => {
  const run = opened([{ id: "g", type: "gate", wait: { until_argv: ["true"], every_s: 60, timeout_s: 3600 } }], 3600);
  const probe = want(run).probes[0] ?? assert.fail("the check gate asked for no check");
  const passed = next(run, { rounds: {}, probes: { [probe.id]: { lastExit: 0, stdoutTail: "", stderrTail: "" } } }, hostAtS(2));
  const { status, output } = recordOf(passed, "g");
  assert.deepEqual([status, (output as JsonObject)["waited_s"]], ["done", 0]);
});
