import assert from "node:assert/strict";
import test from "node:test";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answer, next, openLaunch, want, type Run } from "../src/index.ts";

import { hostAtMs } from "./support/simulate.ts";

function opened(nodes: readonly JsonObject[], atMs: number): Run {
  const launch = runLaunch({ graph: { name: "gate-laws", nodes: [...nodes] } },
    { model: { provider: "p", modelId: "m" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } });
  return openLaunch(launch, "/run", hostAtMs(atMs));
}

function parked(run: Run, key: string): { readonly parkedMs?: number; readonly armedUntilMs?: number; readonly held: string } {
  const child = run.children[key];
  assert.ok(child?.kind === "gate", `no gate is stored under ${key}: ${JSON.stringify(Object.keys(run.children))}`);
  return child.gate as { readonly parkedMs?: number; readonly armedUntilMs?: number; readonly held: string };
}

const HOLD: JsonObject = { id: "go", type: "gate", question: "Ship?", options: ["yes", "no"], hold_timeout: 60 };
const T0 = 1_700_000_000_000;

test("a hold with no default is held from its first park, though its window is ahead", () => {
  const run = opened([HOLD], T0);
  assert.deepEqual([parked(run, "go#0").parkedMs, parked(run, "go#0").armedUntilMs], [T0, T0 + 60_000], JSON.stringify(parked(run, "go#0")));
  assert.equal(want(run).held, true, "a driver may leave this hold: no timer of the engine will settle it");
});

test("a hold whose time ran out with no default goes on holding and keeps the deadline its first park armed", () => {
  let run = opened([HOLD], T0);
  const expiryMs = T0 + 60_000;
  assert.equal(want(run).wakeAtMs, expiryMs, "the first park wakes at the end of its window");

  // The wake lands ON the instant the hold expires, as a late boot's does.
  run = next(run, { rounds: {} }, hostAtMs(expiryMs));
  assert.deepEqual([parked(run, "go#0").parkedMs, parked(run, "go#0").armedUntilMs], [T0, expiryMs],
    "the expired wake re-parks carrying the instant the first park armed");
  assert.equal(want(run).held, true, "an expired hold with no default keeps holding");
  assert.deepEqual(want(run).gates.map(({ id }) => id), ["go"], "and the gate is still one a person answers");
  assert.equal(want(run).wakeAtMs, undefined, "with nothing left to wake it");

  // A wake long after it moves nothing, and the deadline does not move either.
  run = next(run, { rounds: {} }, hostAtMs(expiryMs + 120_000));
  assert.equal(want(run).held, true);
  assert.equal(parked(run, "go#0").armedUntilMs, expiryMs, "no wake buys the hold a fresh window");
  assert.equal(want(run).wakeAtMs, undefined);

  const answered = answer(run, "go", "yes");
  assert.ok("run" in answered, JSON.stringify(answered));
  const done = next(answered.run, { rounds: {} }, hostAtMs(expiryMs + 120_000));
  const record = (want(done).records as unknown as Record<string, JsonObject>)["go"];
  assert.deepEqual([record?.["status"], (record?.["output"] as JsonObject | undefined)?.["answer"]], ["done", "yes"], JSON.stringify(record));
});
