import assert from "node:assert/strict";
import test from "node:test";
import { checkpointOf, RUN_DIR, simulate, typedGraph, type MemoryStore, type Script, type TapeEntry } from "../support/simulate.ts";
import type { RunResult } from "../../src/engine/run-state.ts";
import { dies, GUARANTEES, type AdapterUnderTest, type KitRun, type Seat, type Snapshot } from "./kit.ts";

const WALL_S = 30;

class DriverDied extends Error {}

/** The kit's seats on the tape: a child that holds speaks at once and lands past every window. */
function scriptOf({ graph, seats, answers }: KitRun): Script {
  return {
    node_timeout: WALL_S,
    concurrency: Number(graph["concurrency"]),
    item_concurrency: Number(graph["item_concurrency"]),
    ...(answers === undefined ? {} : { gates: answers }),
    agents: Object.defineProperties({}, Object.fromEntries(Object.entries(seats).map(([key, seat]) => [key, { enumerable: true, get: entriesOf(seat) }]))),
  };
}

/** A child's entry on the tape, which has one for all its rounds and is read once for each prompt that is sent. */
function entriesOf(seat: Seat): () => TapeEntry {
  let prompts = 0;
  return () => {
    prompts += 1;
    return {
      ...(seat.answersOnce === true && prompts > 1 ? { reply: "That is all." } : { answer: seat.says }),
      ...(seat.spends === undefined || prompts > 1 ? {} : { spend_tokens: seat.spends }),
      ...(seat.refused === undefined ? {} : { error: seat.refused }),
      ...(seat.writes === undefined ? {} : { files: seat.writes }),
      ...(seat.holds === true ? { sleep_after: WALL_S + 1 } : {}),
    };
  };
}

const IN_MEMORY: AdapterUnderTest = {
  drive: (run) => {
    const lives: Snapshot[][] = [[]];
    let clockMs: number | undefined;
    let dying = false;
    const look = (atMs: number): void => {
      if (store.run === undefined) return;
      lives.at(-1)?.push({ atMs, checkpoint: checkpointOf(store.run), children: store.children.map(({ key, end, killed }) =>
        ({ key, state: killed === true ? "killed" : end === undefined ? "running" : "ended" })) });
    };
    const store: MemoryStore = {
      children: [],
      onCommit: (side, checkpoint, nowMs) => {
        clockMs = nowMs;
        if (side === "before") dying = lives.length === 1 && dies(run.death, store.run === undefined ? undefined : checkpointOf(store.run), checkpoint);
        look(nowMs);
        if (dying && run.death?.side === side) {
          lives.push([]);
          clockMs += run.death.downMs ?? 0;
          throw new DriverDied();
        }
      },
    };
    const fixture = { name: "adapter-kit", ...typedGraph(run.graph), script: scriptOf(run), trace: {} };
    for (;;) {
      try {
        const { trace, records, clockMs: endedAtMs } = simulate(fixture, clockMs, store);
        const recordFiles = Object.fromEntries([...store.files ?? []].flatMap(([path, { text }]) =>
          path.startsWith(`${RUN_DIR}/nodes/`) ? [[path.slice(RUN_DIR.length + 1), text]] : []));
        return { lives, endedAtMs, recordFiles, outcome: { verdict: trace["verdict"] as RunResult["verdict"], records: Object.fromEntries(records) } };
      } catch (cause) {
        if (!(cause instanceof DriverDied)) throw cause;
      }
    }
  },
};

for (const { law, holds } of GUARANTEES) test(`in-memory adapter: ${law}`, () => holds(IN_MEMORY));

test("in-memory adapter: a driver that dies at any store and is back at once ends the run as one that lived", () => {
  const fixture = { name: "back-at-once", trace: {}, ...typedGraph({
    name: "back-at-once",
    nodes: [
      { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["quick", "slow", "late"], quorum: 1, quorum_drain_s: 1 } },
      { id: "next", type: "agent", goal: "go on", after: ["fan"], inputs: ["fan.items"] },
    ],
    result: "next",
  }), script: { concurrency: 2, item_concurrency: 2, agents: {
    "*": { answer: { ok: true }, sleep_after: 1 }, "fan#1": { answer: { ok: true }, sleep_after: 4 }, "fan#2": { answer: { ok: true }, sleep_after: 4 },
  } } };
  /** The trace of a run whose driver dies on that side of its store number `at`, and how many stores there were. */
  const run = (at: number, side?: "before" | "after") => {
    let stores = 0;
    let clockMs: number | undefined;
    let died = false;
    const store: MemoryStore = { children: [], onCommit: (now, _checkpoint, nowMs) => {
      clockMs = nowMs;
      if (now === "before") stores += 1;
      if (died || stores !== at || now !== side) return;
      died = true;
      throw new DriverDied();
    } };
    for (;;) {
      try {
        return { trace: simulate(fixture, clockMs, store).trace, stores };
      } catch (cause) {
        if (!(cause instanceof DriverDied)) throw cause;
      }
    }
  };
  const lived = run(0);
  for (let at = 1; at <= lived.stores; at += 1) {
    for (const side of ["before", "after"] as const) assert.deepEqual(run(at, side).trace, lived.trace, `${side} store ${String(at)}`);
  }
});
