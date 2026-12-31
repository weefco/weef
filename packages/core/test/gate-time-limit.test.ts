import assert from "node:assert/strict";
import test from "node:test";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { drive, next, want, type ProbeResult, type Run } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { hostAtS } from "./support/simulate.ts";
const FAILS: ProbeResult = { lastExit: 1, stdoutTail: "", stderrTail: "" };

function opened(wait: JsonObject): Run {
  const graph = { name: "limit", nodes: [{ id: "g", type: "gate", wait: { until_argv: ["true"], ...wait } }] };
  return openLaunch(runLaunch({ graph }, { model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } }), "/run", hostAtS(0));
}

for (const [wait, limitS] of [
  [{ every_s: 3600 }, 300], [{ every_s: 600, timeout_s: 1000 }, 300], [{ every_s: 7, timeout_s: 1000 }, 7],
  [{ every_s: 60, timeout_s: 2 }, 2], [{ every_s: 600, timeout_s: 0.5 }, 0.5],
  [{ every_s: 5, check_timeout_s: 900 }, 900], [{ every_s: 60, check_timeout_s: 3 }, 3], [{ check_timeout_s: 900, timeout_s: 20 }, 20],
] as const) {
  test(`a check with ${JSON.stringify(wait)} may run for ${String(limitS)} s`, () => {
    assert.deepEqual(want(opened(wait)).probes.map(({ timeoutS }) => timeoutS), [limitS]);
  });
}

test("the last check before the deadline gets what is left, and one that is cut short leaves the attempt before it standing", () => {
  const seen = (id: string, probe: ProbeResult) => ({ rounds: {}, probes: { [id]: probe } });
  let run = next(opened({ every_s: 4, timeout_s: 10 }), seen("g#0/probe1", FAILS), hostAtS(1));
  for (const atS of [4, 8]) {
    run = next(run, { rounds: {} }, hostAtS(atS));
    const [probe] = want(run).probes;
    assert.equal(probe?.timeoutS, atS === 4 ? 4 : 2);
    if (atS === 4) run = next(run, seen(probe.id, FAILS), hostAtS(5));
  }
  const cut = { lastExit: null, stdoutTail: "", stderrTail: "check timed out after 2s" };
  run = next(run, seen("g#0/probe3", cut), hostAtS(10));
  assert.equal(want(run).wakeAtMs, 10_000);
  const { records } = want(next(run, { rounds: {} }, hostAtS(10)));
  const { status, error, output } = (records as unknown as Record<string, { status: string; error: string; output: JsonObject }>)["g"] ?? assert.fail("the gate is still open");
  assert.deepEqual([status, error, output["last_exit"], output["stderr_tail"]], ["failed", "wait: timed out after 10s (check, attempt 2)", 1, ""]);
});

test("a check that is cut keeps its own record when it is the first, or had a whole cadence", () => {
  const cut = { lastExit: null, stdoutTail: "", stderrTail: "cut" };
  const failed = (run: Run) => {
    const { error, output } = (want(run).records as unknown as Record<string, { error: string; output: JsonObject }>)["g"] ?? assert.fail("the gate is still open");
    return [error, output["last_exit"], output["stderr_tail"]];
  };
  const ended = (run: Run, id: string, atS: number) => failed(next(next(run, { rounds: {}, probes: { [id]: cut } }, hostAtS(atS)), { rounds: {} }, hostAtS(atS)));
  assert.deepEqual(ended(opened({ every_s: 60, timeout_s: 2 }), "g#0/probe1", 2), ["wait: timed out after 2s (check, attempt 1)", null, "cut"]);
  const waited = next(opened({ wait_s: 3, every_s: 60, timeout_s: 5 }), { rounds: {} }, hostAtS(3));
  assert.deepEqual(ended(waited, want(waited).probes[0]?.id ?? "", 5), ["wait: timed out after 5s (check, attempt 1)", null, "cut"]);
  const second = next(next(opened({ every_s: 4, timeout_s: 8 }), { rounds: {}, probes: { "g#0/probe1": FAILS } }, hostAtS(1)), { rounds: {} }, hostAtS(4));
  assert.deepEqual(ended(second, want(second).probes[0]?.id ?? "", 8), ["wait: timed out after 8s (check, attempt 2)", null, "cut"]);
});

test("a gate that ran out of time names check_timeout_s when that is what cut its check off, and only then", () => {
  const cut: ProbeResult = { lastExit: null, stdoutTail: "", stderrTail: "check timed out", cutOff: true };
  const failure = (wait: JsonObject, left: ProbeResult): string | undefined => {
    let run = opened(wait);
    for (let atS = 0; atS < 100; atS += 1) {
      const { probes: [probe], records } = want(run);
      const record = (records as unknown as Record<string, { error?: string }>)["g"];
      if (record !== undefined) return record.error;
      run = next(run, { rounds: {}, ...(probe === undefined ? {} : { probes: { [probe.id]: left } }) }, hostAtS(atS));
    }
    return assert.fail("the gate is still open");
  };
  assert.equal(failure({ every_s: 2, timeout_s: 6 }, cut), "wait: timed out after 6s (check, attempt 3); the check was cut off after 2s: check_timeout_s gives it longer");
  assert.equal(failure({ every_s: 2, timeout_s: 6, check_timeout_s: 3 }, cut), "wait: timed out after 6s (check, attempt 2); the check was cut off after 3s: check_timeout_s gives it longer");
  // The time of the gate itself cut it.
  assert.equal(failure({ every_s: 60, timeout_s: 2 }, cut), "wait: timed out after 2s (check, attempt 1)");
  // It never started, or it said no.
  assert.equal(failure({ every_s: 2, timeout_s: 4 }, { lastExit: null, stdoutTail: "", stderrTail: "spawn /no/such ENOENT" }), "wait: timed out after 4s (check, attempt 2)");
  assert.equal(failure({ every_s: 2, timeout_s: 4 }, FAILS), "wait: timed out after 4s (check, attempt 2)");
});

test("a check that outlasts its cadence is asked again as soon as it is over", () => {
  const run = next(opened({ every_s: 5, check_timeout_s: 60, timeout_s: 1000 }), { rounds: {}, probes: { "g#0/probe1": FAILS } }, hostAtS(40));
  assert.deepEqual(want(next(run, { rounds: {} }, hostAtS(40))).probes.map(({ id, timeoutS }) => [id, timeoutS]), [["g#0/probe2", 60]]);
});

/** A check that dies with its driver at 0.5 s; the next driver starts at `backAtS`. */
async function overACrash(backAtS: number, then?: { readonly probe: ProbeResult; readonly afterS: number }, wait: JsonObject = { timeout_s: 4 }) {
  let nowS = 0;
  let stored = JSON.stringify(opened(wait));
  const givenS: number[] = [];
  const life = (check: (timeoutS: number) => ProbeResult) => drive({
    now: () => nowS * 1000,
    load: () => JSON.parse(stored) as Run,
    save: (run) => {
      stored = JSON.stringify(run);
      // Nothing but the gate's own deadline is left to wait for.
      nowS = Math.max(nowS, (want(run).wakeAtMs ?? 0) / 1000);
    },
    send: () => assert.fail("the graph has no agent"),
    probe: ({ timeoutS }) => check(timeoutS),
    files: { ...hostAtS(0).files, fill: () => {} },
  }, () => assert.fail("the run is stored"));
  await assert.rejects(life(() => { nowS = 0.5; throw new Error("killed"); }), /killed/u);
  nowS = backAtS;
  const { records } = await life((timeoutS) => {
    givenS.push(timeoutS);
    assert.ok(then !== undefined, "the check ran again after its gate's time was up");
    nowS += then.afterS;
    return then.probe;
  });
  const { status, error, output } = (records as unknown as Record<string, { status: string; error?: string; output: JsonObject }>)["g"] ?? assert.fail("the gate is still open");
  return { givenS, status, error, attempt: output["attempt"], exit: output["last_exit"] };
}

test("a gate whose time ran out while no driver lived fails, and its check is not run again", async () => {
  assert.deepEqual(await overACrash(5.5), { givenS: [], status: "failed", error: "wait: timed out after 5s (check, attempt 1)", attempt: 1, exit: null });
});

test("a check that a crash cut off runs again with what is left of its gate's time", async () => {
  const cut = { probe: { lastExit: null, stdoutTail: "", stderrTail: "cut" }, afterS: 2.5 };
  assert.deepEqual(await overACrash(1.5, cut), { givenS: [2.5], status: "failed", error: "wait: timed out after 4s (check, attempt 1)", attempt: 1, exit: null });
  const passes = { probe: { lastExit: 0, stdoutTail: "", stderrTail: "" }, afterS: 2 };
  assert.deepEqual(await overACrash(1.5, passes), { givenS: [2.5], status: "done", error: undefined, attempt: 1, exit: 0 });
});

test("a check that a crash cut off gets its whole cadence again when its gate has the time", async () => {
  const passes = { probe: { lastExit: 0, stdoutTail: "", stderrTail: "" }, afterS: 2 };
  assert.deepEqual((await overACrash(50, passes, { every_s: 7, timeout_s: 100 })).givenS, [7]);
});
