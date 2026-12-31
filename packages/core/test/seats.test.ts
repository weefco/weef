import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { drive, hostEnv, next, open, spoke, view, want, type Command, type Harness, type Host, type Prompt, type RoundEnd, type Run, type StepView } from "../src/index.ts";
import { resumed } from "../src/run.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const one = (step: JsonObject): JsonObject => ({ name: String(step["id"]), nodes: [step], result: String(step["id"]) });
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Looks until `is` holds, so a slow machine only makes the test wait longer. */
async function until(what: string, is: () => boolean): Promise<void> {
  for (let tries = 0; !is(); tries += 1) {
    assert.ok(tries < 2000, `it never came to: ${what}`);
    await pause(5);
  }
}

function opened(graph: JsonObject, runDir: string, host: Partial<Host> = {}): Run {
  const door = open(graph, { env: hostEnv(), model: { provider: "test", modelId: "test" }, runDir }, { nowMs: Date.now(), draw: () => 0, files: NO_FILES, ...host });
  assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
  return door.run;
}

/** The seats that the runs of a test share, first come first served, and what their agents did, in order. */
class Machine {
  readonly log: string[] = [];
  most = 0;
  readonly #cap: number;
  readonly #seats = new Set<string>();
  #queue: string[] = [];
  #working = 0;
  readonly #enders = new Map<string, () => void>();
  constructor(cap: number) { this.#cap = cap; }

  /** Ends the round of `id` now, whatever its work was to take. */
  end(id: string): void { this.#enders.get(id)?.(); }

  /** Drives a run of `graph` to its end; `work` says how long a prompt's agent takes and what it comes to. */
  drive(graph: JsonObject, work: (prompt: Prompt) => { readonly ms: number; readonly end?: Partial<RoundEnd> }) {
    const name = String(graph["name"]);
    const at: { run?: Run; take?: (command: Command) => void } = {};
    const harness: Harness = {
      load: () => at.run,
      save: (run) => { at.run = JSON.parse(JSON.stringify(run)) as Run; },
      send: (prompt) => {
        this.log.push(`${prompt.id} starts`);
        this.#working += 1;
        this.most = Math.max(this.most, this.#working);
        let over = false;
        const leave = (how: string): void => { if (over) return; over = true; this.#working -= 1; this.log.push(`${prompt.id} ${how}`); };
        const { ms, end = {} } = work(prompt);
        const ended = new Promise<RoundEnd>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const finish = (): void => { clearTimeout(timer); leave("ends"); resolve({ turns: spoke(answerFence({ ok: true })), endedAtMs: Date.now(), ...end }); };
          this.#enders.set(prompt.id, finish);
          timer = setTimeout(finish, ms);
        });
        return { said: () => [], ended, end: () => { leave("is ended"); } };
      },
      rejoin: () => ({}),
      probe: () => pause(5).then(() => ({ lastExit: 0, stdoutTail: "", stderrTail: "" })),
      commands: (take) => { at.take = take; },
      seats: ({ prompts, queued }) => {
        const mine = [...prompts, ...queued].map(({ key }) => `${name} ${key}`);
        const wanted = (seat: string): boolean => !seat.startsWith(`${name} `) || mine.includes(seat);
        for (const seat of this.#seats) if (!wanted(seat)) this.#seats.delete(seat);
        this.#queue = [...new Set([...this.#queue.filter(wanted), ...mine])].filter((seat) => !this.#seats.has(seat));
        for (const seat of this.#queue.splice(0, this.#cap - this.#seats.size)) this.#seats.add(seat);
        return mine.filter((seat) => this.#seats.has(seat)).map((seat) => seat.slice(name.length + 1));
      },
    };
    const runDir = mkdtempSync(join(tmpdir(), "weef-seats-"));
    return { over: drive(harness, () => opened(graph, runDir, { seats: [] })), at, step: (id: string) => stepOf(at.run as Run, id) };
  }
}

function stepOf(run: Run, id: string): StepView {
  const step = view(run).steps.find((candidate) => candidate.id === id);
  assert.ok(step !== undefined, `no step ${id}`);
  return step;
}

test("the time a step waits for a seat is no part of its timeout, and it says that it waits", async () => {
  const machine = new Machine(1);
  const first = machine.drive(one(agent("a")), () => ({ ms: 60_000 }));
  await until("a to start", () => machine.log.includes("a#0/1 starts"));
  const second = machine.drive(one(agent("b", { timeout: 1 })), () => ({ ms: 60_000 }));
  await until("b to wait for a seat", () => second.at.run !== undefined && second.step("b").state === "pending");
  const waits = second.step("b");
  assert.equal(waits.state, "pending");
  assert.ok(waits.state === "pending" && waits.waitsForSeatSinceMs !== undefined && waits.waitsFor.length === 0);
  machine.end("a#0/1");
  await until("b to start", () => machine.log.includes("b#0/1 starts"));
  assert.equal((await first.over).result?.verdict, "done");
  machine.end("b#0/1");
  assert.equal((await second.over).result?.verdict, "done");
  assert.deepEqual(machine.log, ["a#0/1 starts", "a#0/1 ends", "b#0/1 starts", "b#0/1 ends"]);
  const [a, b] = [first.step("a"), second.step("b")];
  assert.ok(a.state === "done" && b.state === "done" && (b.startedAtMs ?? 0) >= (a.endedAtMs ?? Infinity), "its time began before it had a seat");
});

test("a step that no seat comes free for within its timeout fails, and was never asked", async () => {
  const machine = new Machine(1);
  const first = machine.drive(one(agent("a")), () => ({ ms: 60_000 }));
  await until("a to start", () => machine.log.includes("a#0/1 starts"));
  const second = machine.drive(one(agent("b", { timeout: 1, retry: { transient: 3, bounded: 3 } })), () => ({ ms: 0 }));
  assert.equal((await second.over).result?.verdict, "failed");
  const b = second.step("b");
  assert.ok(b.state === "failed" && b.startedAtMs === undefined);
  assert.deepEqual([b.errorClass, b.attempts, b.error], ["seat_wait", 0, "no seat was free for it within 1s, so it was not asked"]);
  machine.end("a#0/1");
  await first.over;
  assert.deepEqual(machine.log, ["a#0/1 starts", "a#0/1 ends"]);
});

test("a run that waits for a seat can be stopped", async () => {
  const machine = new Machine(1);
  const first = machine.drive(one(agent("a")), () => ({ ms: 60_000 }));
  await until("a to start", () => machine.log.includes("a#0/1 starts"));
  const second = machine.drive(one(agent("b")), () => ({ ms: 0 }));
  await until("b to take the stop", () => second.at.take !== undefined && second.at.run !== undefined);
  second.at.take?.({ id: "1", do: "stop" });
  assert.equal((await second.over).result?.verdict, "stopped");
  assert.deepEqual(machine.log, ["a#0/1 starts"], "the stop waited for the seat");
  machine.end("a#0/1");
  await first.over;
  assert.deepEqual(machine.log, ["a#0/1 starts", "a#0/1 ends"]);
});

test("a correction goes to the agent that has the seat, and a step that waits to be asked again has given its own back", async () => {
  const garbled = { turns: spoke("no answer") };
  const refused = { turns: [], death: { kind: "model-error", detail: "error code: 503 - no healthy upstream" } } as const;
  const corrected = new Machine(1);
  const a = corrected.drive(one(agent("a", { schema: { type: "object", required: ["ok"] } })), ({ id }) => ({ ms: 100, end: id === "a#0/1" ? garbled : {} }));
  await pause(20);
  const b = corrected.drive(one(agent("b")), () => ({ ms: 10 }));
  await Promise.all([a.over, b.over]);
  assert.deepEqual(corrected.log.filter((line) => line.endsWith("starts")), ["a#0/1 starts", "a#0/2 starts", "b#0/1 starts"]);

  const retried = new Machine(1);
  const c = retried.drive(one(agent("c", { retry: { transient: 1, bounded: 0 } })), ({ id }) => ({ ms: 100, end: id === "c#0/1" ? refused : {} }));
  await pause(20);
  const d = retried.drive(one(agent("d")), () => ({ ms: 10 }));
  assert.equal((await c.over).result?.verdict, "done");
  await d.over;
  assert.deepEqual(retried.log.filter((line) => line.endsWith("starts")), ["c#0/1 starts", "d#0/1 starts", "c#0/2 starts"]);
});

test("every item and every batch takes a seat, and a gate takes none", async () => {
  const machine = new Machine(2);
  const { over } = machine.drive({
    name: "many", concurrency: 6, item_concurrency: 6,
    nodes: [
      { id: "ready", type: "gate", wait: { until_argv: ["true"], every_s: 1, timeout_s: 60 } },
      agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r", "s"] } }),
      agent("sum", { after: ["fan"], consolidate: { from: "fan", batch: 2 } }),
      agent("last", { after: ["sum", "ready"] }),
    ],
    result: "last",
  }, () => ({ ms: 30 }));
  assert.equal((await over).result?.verdict, "done");
  assert.equal(machine.most, 2);
  assert.equal(machine.log.filter((line) => line.endsWith("starts")).length, 7);
});

test("a fan-out that has its quorum starts no item that still waits for a seat, and waits for none", async () => {
  const machine = new Machine(1);
  const { over, step } = machine.drive({
    name: "quorum", concurrency: 3, item_concurrency: 3,
    nodes: [agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum: 1 } }), agent("last", { after: ["fan"] })],
    result: "last",
  }, () => ({ ms: 30 }));
  assert.equal((await over).result?.verdict, "done");
  assert.deepEqual(machine.log.filter((line) => line.endsWith("starts")), ["fan#0/1 starts", "last#0/1 starts"]);
  assert.equal(step("fan").state, "done");
});

test("a wait for a seat begins again with the driver that takes the run up", () => {
  const HOUR_MS = 3_600_000;
  const at = (nowMs: number, seats: readonly string[]): Host => ({ nowMs, draw: () => 0, files: NO_FILES, seats });
  // The run dir is a name only: nothing is written below it.
  const left = opened(one(agent("a", { timeout: 10 })), "/tmp/weef-seats", at(0, []));
  assert.equal(next(left, { rounds: {} }, at(HOUR_MS, [])).ended?.verdict, "failed");
  const again = next(resumed(left, HOUR_MS), { rounds: {} }, at(HOUR_MS, []));
  assert.deepEqual(want(again).queued, [{ key: "a#0", sinceMs: HOUR_MS }]);
  const asked = next(again, { rounds: {} }, at(HOUR_MS + 9000, ["a#0"]));
  assert.deepEqual(want(asked).prompts.map(({ id }) => id), ["a#0/1"]);
  assert.equal(want(asked).wakeAtMs, HOUR_MS + 9000 + 10_000);
});
