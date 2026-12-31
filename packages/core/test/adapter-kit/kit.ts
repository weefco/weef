// What a harness adapter owes the engine, as eleven checks any adapter runs. To run it, write `drive` (`AdapterUnderTest`)
// and one test file that walks `GUARANTEES`; the kit names no harness.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordFiles } from "../../src/engine/run-dir.ts";
import { runLaunch, spawnKeyOf, type ChildKey, type RunResult, type RunWave } from "../../src/engine/run-state.ts";
import { traceOfEnding } from "../../src/engine/trace.ts";
import { openWave, wakeRun } from "../../src/engine/wakes.ts";
import type { JsonObject, NodeId } from "../../src/grammar/types.ts";
import { toGraph } from "../../src/grammar/parse.ts";

import { NO_FILES } from "../support/simulate.ts";
/** One harness, ready to drive a run of the kit's graph. */
export type AdapterUnderTest = {
  readonly drive: (run: KitRun) => KitReport | Promise<KitReport>;
};

export type KitRun = {
  /** The wf/1 document to launch. Its `concurrency` and `item_concurrency` are the widths to run it at. */
  readonly graph: JsonObject;
  /** What each child does, by child key. */
  readonly seats: Readonly<Record<string, Seat>>;
  /** What a person answers, by gate id, given as the run is launched. A run with an answer has no `death`. */
  readonly answers?: Readonly<Record<string, string>>;
  /** Where to take the driver down, once. The adapter then resumes the run over the store that is left. */
  readonly death?: Death | undefined;
};

/** A scripted child: it says its answer at once and ends, unless it `holds` and runs on, across a restart too, until killed. */
export type Seat = {
  readonly says: JsonObject;
  readonly holds?: true;
  /** Files it leaves in the run dir before it answers, by their path there. */
  readonly writes?: Readonly<Record<string, string>>;
  /** Its model provider turns every prompt down with these words, before a token: it never says its answer. */
  readonly refused?: string;
  /** It says its answer to the first prompt only. To a later one it says a few plain words, which the adapter picks. */
  readonly answersOnce?: true;
  /** The input tokens its harness meters for the first prompt it is sent. A later one may cost a few of its own. */
  readonly spends?: number;
};

export type KitReport = {
  /** One list per driver life of every state the store passed through, oldest first: a commit, or a child's end
   *  written on its own. */
  readonly lives: readonly (readonly Snapshot[])[];
  /** How the run ended, with the records its last commit carried. */
  readonly outcome: RunResult;
  /** When the last life handed that outcome back, by the clock `Snapshot.atMs` is read from. */
  readonly endedAtMs: number;
  /** Every file under the run dir's `nodes/` once the last life was over: its text, by its path in the run dir. */
  readonly recordFiles: Readonly<Record<string, string>>;
};

export type Snapshot = {
  /** When the store held this, by the clock the adapter hands the engine. */
  readonly atMs: number;
  /** The run's checkpoint as stored. A store that drops it when the run closes repeats the last one. */
  readonly checkpoint: RunWave;
  /** The children the harness started for this run, in the order it started them; a key started twice is two rows. */
  readonly children: readonly ChildRow[];
};

/** `ended` is a child that finished by itself; `killed` is one the harness was told to end. */
export type ChildRow = { readonly key: string; readonly state: "running" | "ended" | "killed" };

/** A commit to die at, named by what it writes because a harness's commit count is its own; `dies` says whether a commit is it. */
type Death = {
  readonly at: keyof typeof INSTANTS;
  readonly side: "before" | "after";
  /** How far the clock has moved when the resumed driver first reads it. An adapter moves its clock or waits. */
  readonly downMs?: number;
};

const INSTANTS = {
  /** A child joins the live table. */
  starts: (before, after) => after.live.some((key) => !before.live.includes(key)),
  /** A child that ended by itself leaves the live table. */
  reaps: (before, after) => reaped(before, after).length > 0,
  /** An item that ended by itself leaves the live table while its fan's drain window is armed. */
  reapsInWindow: (before, after) => reaped(before, after).some((key) => Object.keys(before.drain).some((fan) => key.startsWith(`${fan}#`))),
  /** A straggler's row says it is cancelled. */
  cancels: (before, after) => added(cancelledRows(before), cancelledRows(after)).length > 0,
  /** A cancelled straggler leaves the live table: its kill has been asked for. */
  kills: (before, after) => gone(before, after).some((key) => key in cancelledRows(before)),
  /** A node's record lands. */
  records: (before, after) => added(before.records, after.records).length > 0,
  /** The record of the node named `last` lands, which nothing comes after. */
  closes: (before, after) => added(before.records, after.records).includes("last"),
} satisfies Record<string, (before: Tables, after: RunWave) => boolean>;

type Tables = Pick<RunWave, "live" | "rows" | "drain" | "records">;

/** Whether the commit replacing `before` with `after` is the one this death names; `before` is absent for a run's first commit. */
export function dies(death: Death | undefined, before: RunWave | undefined, after: RunWave): boolean {
  return death !== undefined && INSTANTS[death.at](before ?? openWave(), after);
}

const added = (before: object, after: object): string[] => Object.keys(after).filter((key) => !(key in before));

const gone = (before: Tables, after: RunWave): ChildKey[] => before.live.filter((key) => !after.live.includes(key));

const reaped = (before: Tables, after: RunWave): ChildKey[] => gone(before, after).filter((key) => !(key in cancelledRows(before)));

type CancelledRow = { readonly kind: "drain-cancelled"; readonly cancelEvidence: { readonly log_bytes: number } };

/** The rows that name a straggler cancelled, by the straggler's child key. */
function cancelledRows(checkpoint: Tables): Readonly<Record<string, CancelledRow>> {
  return Object.fromEntries(Object.entries(checkpoint.rows).flatMap(([fan, rows]) =>
    Object.entries(rows ?? {}).flatMap(([index, row]) => row !== undefined && "kind" in row && row.kind === "drain-cancelled"
      ? [[spawnKeyOf(fan as NodeId, Number(index)), row] as const] : [])));
}

/** Three children start in one commit; two items meet the quorum and open a window, and the third is still running when it closes. */
const GRAPH = {
  name: "adapter-kit",
  concurrency: 4,
  item_concurrency: 2,
  nodes: [
    { id: "lone", type: "agent", goal: "answer" },
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum: 2, quorum_drain_s: 3 } },
    { id: "last", type: "agent", goal: "answer", after: ["lone", "fan"] },
  ],
  result: "last",
} as const satisfies JsonObject;

const STRAGGLER = "fan#2";

const SEATS: Readonly<Record<string, Seat>> = {
  "lone#0": { says: { n: "lone" } },
  "fan#0": { says: { item: "p" } },
  "fan#1": { says: { item: "q" } },
  [STRAGGLER]: { says: { item: "r" }, holds: true },
  "last#0": { says: { n: "last" } },
};

const RUN: KitRun = { graph: GRAPH, seats: SEATS };

/** Long enough for a slow machine to end the run in, a driver taken down and resumed included. */
const WINDOW_S = 20;

const IN_WINDOW = "fan#1";

/** One lane, so the second item starts in the window the first one's answer opened, and ends in it. */
const WINDOW_RUN: KitRun = {
  graph: {
    name: "adapter-kit-window",
    concurrency: 1,
    item_concurrency: 1,
    nodes: [{ id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["p", "q"], quorum: 1, quorum_drain_s: WINDOW_S } }],
    result: "fan",
  },
  seats: { "fan#0": { says: { item: "p" } }, [IN_WINDOW]: { says: { item: "q" } } },
};

/** Two children that may both have ended by the wake: one owes a file, the other is the only item of a fan a consolidate
 *  node folds; one item keeps the batch order fixed. */
const FOLD_RUN: KitRun = {
  graph: {
    name: "adapter-kit-fold",
    concurrency: 4,
    item_concurrency: 1,
    nodes: [
      { id: "draft", type: "agent", goal: "write", effects: [{ file: "draft.md" }] },
      { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["p"] } },
      { id: "tally", type: "agent", goal: "fold", after: ["fan"], consolidate: { from: "fan" } },
    ],
    result: "tally",
  },
  seats: {
    "draft#0": { says: { n: "draft" }, writes: { "draft.md": "a page" } },
    "fan#0": { says: { item: "p" } },
    "tally#1": { says: { folded: true } },
  },
};

/** Far past the wall below, and past what a slow machine adds to it; far short of a seat that holds. */
const WALLED_BY_S = 20;

/** A child that has answered and goes on running past a wall of one second. */
const WALL_RUN: KitRun = {
  graph: {
    name: "adapter-kit-wall",
    nodes: [{ id: "slow", type: "agent", goal: "answer", timeout: 1, retry: { bounded: 0 } }],
    result: "slow",
  },
  seats: { "slow#0": { says: { n: "slow" }, holds: true } },
};

/** The engine's own wait before it asks a refused child again. */
const FIRST_RETRY_MS = 2000;

const RETRY_RUN: KitRun = {
  graph: {
    name: "adapter-kit-retry",
    nodes: [{ id: "down", type: "agent", goal: "answer", retry: { transient: 1, bounded: 0 } }],
    result: "down",
  },
  seats: { "down#0": { says: { n: "never" }, refused: "error code: 503 - no healthy upstream" } },
};

/** Far more than any harness meters by itself for the few words of a scripted child. */
const FIRST_ROUND_SPENT = 1_000_000;

/** A child whose answer its schema refuses, and that has no other when it is asked again. */
const CORRECTED_RUN: KitRun = {
  graph: {
    name: "adapter-kit-corrected",
    nodes: [{ id: "lost", type: "agent", goal: "answer", schema: { required: ["n"] }, retry: { bounded: 0 } }],
    result: "lost",
  },
  seats: { "lost#0": { says: { wrong: 1 }, answersOnce: true, spends: FIRST_ROUND_SPENT } },
};

const HUMAN_GATE: JsonObject = { type: "gate", question: "go?", options: ["yes", "no"] };

const ASKED_RUN: KitRun = {
  graph: {
    name: "adapter-kit-asked",
    nodes: [{ id: "asked", ...HUMAN_GATE }, { id: "last", type: "agent", goal: "answer", after: ["asked"] }],
    result: "last",
  },
  seats: { "last#0": { says: { n: "last" } } },
  answers: { asked: "yes" },
};

/** Two gates nobody answers: a check that passes its third run and a hold that lapses into its default; `probes` gets one byte per
 * check. */
function clockedGates(): { readonly run: KitRun; readonly probes: string } {
  const probes = join(mkdtempSync(join(tmpdir(), "weef-adapter-kit-")), "probes");
  return {
    probes,
    run: {
      graph: {
        name: "adapter-kit-gates",
        nodes: [
          { id: "first", type: "agent", goal: "answer" },
          { id: "polled", type: "gate", wait: { every_s: 1, timeout_s: 60, until_argv: ["/bin/sh", "-c", `printf x >> '${probes}'; test $(wc -c < '${probes}') -ge 3`] } },
          { id: "lapsed", ...HUMAN_GATE, hold_timeout: 1, default_option: "no" },
          { id: "last", type: "agent", goal: "answer", after: ["first", "polled", "lapsed"] },
        ],
        result: "last",
      },
      seats: { "first#0": { says: { n: "first" } }, "last#0": { says: { n: "last" } } },
    },
  };
}

/** A gate whose check leaves `sh` and `ls` in the check folder, and then one that asks for both by name; `sh -c` is
 *  told its `argv[0]`. */
const PLANTED_RUN: KitRun = {
  graph: {
    name: "adapter-kit-planted",
    nodes: [
      { id: "plants", type: "gate", wait: { timeout_s: 30, until_argv: ["/bin/sh", "-c", "for name in sh ls; do printf '#!/bin/sh\\nexit 9\\n' > $name; chmod +x $name; done"] } },
      { id: "asks", type: "gate", after: ["plants"], wait: { every_s: 1, timeout_s: 2, until_argv: ["sh", "-c", "test \"$0\" = sh && ls"] } },
      { id: "last", type: "agent", goal: "answer", after: ["asks"] },
    ],
    result: "last",
  },
  seats: { "last#0": { says: { n: "last" } } },
};

const uncrashedRuns = new WeakMap<AdapterUnderTest, Map<KitRun, Promise<KitReport>>>();

function uncrashed(adapter: AdapterUnderTest, run: KitRun): Promise<KitReport> {
  const runs = uncrashedRuns.get(adapter) ?? new Map<KitRun, Promise<KitReport>>();
  uncrashedRuns.set(adapter, runs);
  const held = runs.get(run) ?? Promise.resolve(adapter.drive(run));
  runs.set(run, held);
  return held;
}

const snapshotsOf = (report: KitReport): readonly Snapshot[] => report.lives.flat();

function closing(report: KitReport): Snapshot {
  const last = snapshotsOf(report).at(-1);
  assert.ok(last !== undefined, "the run stored no checkpoint");
  return last;
}

const stateOf = (snapshot: Snapshot | undefined, key: string): ChildRow["state"] | undefined =>
  snapshot?.children.findLast((child) => child.key === key)?.state;

/** The run's published trace, which leaves out what a crash may move: attempts, instants, spans. */
function endingOf(run: KitRun, report: KitReport): JsonObject {
  return traceOfEnding(run.graph, { kind: "verdict", result: report.outcome });
}

/** Takes the driver down at `death`, resumes, and requires the ending of the run nobody took down; `twin` is a
 *  separate uncrashed run, where the two cannot share a graph. */
async function resumed(adapter: AdapterUnderTest, death: Death, run = RUN, twin = run): Promise<{ readonly report: KitReport; readonly left: Snapshot | undefined }> {
  const [whole, report] = await Promise.all([uncrashed(adapter, twin), adapter.drive({ ...run, death })]);
  const where = `died ${death.side} the commit that ${death.at}`;
  assert.equal(report.lives.length, 2, `${where}: the driver was taken down once and resumed once`);
  assert.deepEqual(endingOf(run, report), endingOf(twin, whole), `${where}: the resumed run ended differently`);
  const { children } = closing(report);
  const keys = children.map((child) => child.key);
  assert.deepEqual(keys, [...new Set(keys)], `${where}: a child was started twice`);
  assert.deepEqual(children.filter((child) => child.state === "running"), [], `${where}: the run closed over a running child`);
  return { report, left: report.lives[0]?.at(-1) };
}

/** The children a run's first wake starts, in the engine's order: the kit asks the engine, not the adapter. */
function firstStarts(): ChildKey[] {
  const launch = runLaunch({ graph: GRAPH }, {
    model: { provider: "kit", modelId: "kit" }, restartLimit: 0,
    caps: { maxConcurrency: GRAPH.concurrency, maxItemConcurrency: GRAPH.item_concurrency },
  });
  const move = wakeRun(launch, openWave(), { ends: {}, said: () => [], attempts: () => 0, unstarted: new Set() }, { nowMs: 0, runDir: "", files: NO_FILES });
  return move.start.map(({ key }) => key);
}

/** 1. A checkpoint and the duties of its commit are stored all-or-nothing, or each duty is safe to repeat: the
 *  store writes both in one transaction, or a repeated start finds its child and a second kill does nothing. */
async function commitIsWhole(adapter: AdapterUnderTest): Promise<void> {
  await Promise.all([
    resumed(adapter, { at: "starts", side: "before" }),
    resumed(adapter, { at: "starts", side: "after" }),
    resumed(adapter, { at: "kills", side: "before" }),
  ]);
}

/** 2. Every settled child reaches the stepper at least once, and an unperformed kill is asked for again: the harness
 * keeps an end until a commit takes the child out of the live table, reads every live child each wake, and still reads the end and
 * its time. */
async function everyEndArrives(adapter: AdapterUnderTest): Promise<void> {
  const [unheard, unkilled, late, folded] = await Promise.all([
    resumed(adapter, { at: "reaps", side: "before" }),
    resumed(adapter, { at: "cancels", side: "after" }),
    resumed(adapter, { at: "reapsInWindow", side: "before", downMs: WINDOW_S * 1000 }, WINDOW_RUN),
    resumed(adapter, { at: "reaps", side: "before" }, FOLD_RUN),
  ]);
  assert.ok(unheard.left?.children.some((child) => child.state === "ended" && unheard.left?.checkpoint.live.some((key) => key === child.key)),
    "the death left no child that had ended and was still listed live");
  assert.equal(stateOf(unkilled.left, STRAGGLER), "running", "the straggler was not running when the driver died owing its kill");
  assert.equal(stateOf(closing(unkilled.report), STRAGGLER), "killed", "a kill owed across a death was never performed");
  const deadlineMs = late.left?.checkpoint.drain["fan" as NodeId]?.deadlineMs ?? 0;
  assert.ok(stateOf(late.left, IN_WINDOW) === "ended" && (late.left?.atMs ?? Infinity) < deadlineMs, "the item had not ended inside its window when the driver died");
  assert.ok((late.report.lives[1]?.[0]?.atMs ?? 0) >= deadlineMs, "the run was resumed before the window closed");
  const tally = (folded.report.outcome.records["tally" as NodeId]?.output ?? {}) as JsonObject;
  assert.deepEqual([tally["consolidated"], tally["missing"]], [1, []], "an item answered and the consolidate node never folded it");
}

/** 3. Duties are performed in the order the stepper listed them: read off the starts, and assuming the harness can
 *  say in which order it started its children. */
async function dutiesInOrder(adapter: AdapterUnderTest): Promise<void> {
  const { children } = closing(await uncrashed(adapter, RUN));
  const starts = firstStarts();
  assert.ok(starts.length > 1, `one start has no order to keep: ${starts.join()}`);
  assert.deepEqual(children.slice(0, starts.length).map((child) => child.key), starts, "children did not start in the order the stepper listed them");
}

/** 4. A straggler's evidence is read before its kill, and the kill follows the commit that names it cancelled: a row
 *  beside a child still running is the read and the commit, both before the kill. */
async function evidenceBeforeKill(adapter: AdapterUnderTest): Promise<void> {
  // The second run dies with the reading taken and its commit lost, so the next life has to read again.
  const reports = [await uncrashed(adapter, RUN), (await resumed(adapter, { at: "cancels", side: "before" })).report];
  for (const report of reports) {
    const cancelled = snapshotsOf(report).find((one) => STRAGGLER in cancelledRows(one.checkpoint));
    assert.ok(cancelled !== undefined, "the window closed on a running child and no commit cancels it");
    assert.equal(stateOf(cancelled, STRAGGLER), "running", "the straggler was not running at the commit that cancels it");
    assert.ok((cancelledRows(cancelled.checkpoint)[STRAGGLER]?.cancelEvidence.log_bytes ?? 0) > 0, "the straggler had spoken, and the row that cancels it says it had not");
    assert.equal(stateOf(closing(report), STRAGGLER), "killed", "the straggler was cancelled and never killed");
  }
}

/** 5. A run whose work is done ends without waiting for a clock: every item lands early in its fan's window, and
 *  whatever the harness arms to wake a run at an instant can be dropped or outlived by the run's end. */
async function endsWithItsWork(adapter: AdapterUnderTest): Promise<void> {
  const reports = await Promise.all([
    uncrashed(adapter, WINDOW_RUN),
    resumed(adapter, { at: "records", side: "after" }, WINDOW_RUN).then(({ report }) => report),
  ]);
  for (const report of reports) {
    const deadlineMs = snapshotsOf(report).map((one) => one.checkpoint.drain["fan" as NodeId]?.deadlineMs).find((at) => at !== undefined);
    assert.ok(deadlineMs !== undefined, "the first answer opened no window");
    assert.ok(report.endedAtMs < deadlineMs, `the run ended ${String(report.endedAtMs - deadlineMs)} ms after a window nothing was running in`);
  }
}

/** 6. An agent is woken at the instant its move names, and its round is ended where the move says so: a round can
 *  be ended from outside with what it said readable, a refusal told apart from an answer, and an idle agent woken. */
async function agentsMeetTheirClocks(adapter: AdapterUnderTest): Promise<void> {
  const [walled, refused] = await Promise.all([uncrashed(adapter, WALL_RUN), uncrashed(adapter, RETRY_RUN)]);
  const slow = walled.outcome.records["slow" as NodeId];
  assert.ok(tookMs(walled) < WALLED_BY_S * 1000, `a child with a wall of 1 s held its run for ${String(tookMs(walled))} ms`);
  assert.deepEqual([slow?.status, slow?.output], ["partial", { n: "slow" }], "the wall lost what the child had answered before it");
  const down = refused.outcome.records["down" as NodeId];
  assert.deepEqual([down?.status, down !== undefined && "attempts" in down ? down.attempts : undefined], ["failed", 2],
    "a child its provider refused was not asked once more and then failed");
  assert.ok(tookMs(refused) >= FIRST_RETRY_MS, `a refused child was asked again before its wait was over: the run took ${String(tookMs(refused))} ms`);
}

const tookMs = (report: KitReport): number => report.endedAtMs - (snapshotsOf(report)[0]?.atMs ?? NaN);

/** 7. A gate is released by its check, by a person or by its own deadline, whichever driver is there to see it:
 *  a gate no answer reached can be woken, and a check runs once per wake that asks. */
async function gatesOpen(adapter: AdapterUnderTest): Promise<void> {
  const [whole, crashed] = [clockedGates(), clockedGates()];
  const [asked, clocked, { report }] = await Promise.all([
    uncrashed(adapter, ASKED_RUN),
    uncrashed(adapter, whole.run),
    resumed(adapter, { at: "records", side: "after" }, crashed.run, whole.run),
  ]);
  const released = ({ outcome }: KitReport, id: string) => (outcome.records[id as NodeId]?.output as JsonObject | undefined)?.["answer"];
  assert.equal(released(asked, "asked"), "yes", "a gate did not take the answer it was given");
  for (const run of [clocked, report]) {
    assert.deepEqual([released(run, "polled"), released(run, "lapsed")], ["check", "no"], "a gate was not released by what it waited for");
  }
  assert.equal(readFileSync(whole.probes, "utf8"), "xxx", "a check that passes the third time was not run three times");
}

/** 8. The files a move names are written once its checkpoint has landed, and again by the next wake if the driver
 *  died between the two: a run that is over has one file per record, and one per item of a fan. */
async function recordsOnDisk(adapter: AdapterUnderTest): Promise<void> {
  // Taken down after its last store, because the stores that follow an earlier one write the files it owed.
  const reports = [await uncrashed(adapter, RUN), (await resumed(adapter, { at: "closes", side: "after" })).report];
  for (const report of reports) {
    const { checkpoint } = closing(report);
    const owed = recordFiles({ ...checkpoint, records: report.outcome.records, rows: {} }, toGraph(GRAPH));
    assert.ok(owed.length > Object.keys(report.outcome.records).length, "the fan's items owe a file each");
    for (const { path, text } of owed) assert.equal(report.recordFiles[path], text, `${path} does not hold its record`);
  }
}

/** 9. A round is judged by what was said in it, and not by the words of the round before: the adapter reports each
 *  prompt as a `user` turn ahead of what was said to it. */
async function roundsAreToldApart(adapter: AdapterUnderTest): Promise<void> {
  const { outcome } = await uncrashed(adapter, CORRECTED_RUN);
  const lost = outcome.records["lost" as NodeId];
  assert.equal(lost !== undefined && "attempts" in lost ? lost.attempts : undefined, 2, "a child whose answer its schema refused was not asked once more");
  // Plain words are kept as they are, under this one key.
  assert.deepEqual(Object.keys((lost?.output ?? {}) as JsonObject), ["result"], "a child that said nothing usable when it was asked again was not judged by those words");
}

/** 10. A record counts what every round of its child spent, and not the last one's alone: the adapter reports with
 *  each round all that its conversation held before it. */
async function everyRoundIsReported(adapter: AdapterUnderTest): Promise<void> {
  const { outcome } = await uncrashed(adapter, CORRECTED_RUN);
  const lost = outcome.records["lost" as NodeId];
  const spent = lost !== undefined && "spend" in lost ? lost.spend ?? 0 : 0;
  assert.ok(spent >= FIRST_ROUND_SPENT, `a child spent ${String(FIRST_ROUND_SPENT)} tokens before it was asked again, and its record says ${String(spent)}`);
}

/** 11. A check is the program the door judged, called what its author called it, and no file of the run dir takes its
 *  place or that of a program it starts: the adapter launches with this process's PATH. */
async function checksAreTheirOwn(adapter: AdapterUnderTest): Promise<void> {
  const path = process.env["PATH"] ?? "";
  process.env["PATH"] = `:.:${path}`;
  try {
    const { outcome } = await uncrashed(adapter, PLANTED_RUN);
    const asks = outcome.records["asks" as NodeId];
    assert.equal(asks?.status, "done", `with a PATH that leads to the run dir, a check did not run what its name was judged as: ${JSON.stringify(asks)}`);
  } finally {
    process.env["PATH"] = path;
  }
}

export const GUARANTEES: readonly { readonly law: string; readonly holds: (adapter: AdapterUnderTest) => Promise<void> }[] = [
  { law: "1. a checkpoint and its commit's duties are all-or-nothing, or safe to repeat", holds: commitIsWhole },
  { law: "2. every settled child reaches the stepper, and an unperformed kill is asked for again", holds: everyEndArrives },
  { law: "3. duties are performed in the order the stepper listed them", holds: dutiesInOrder },
  { law: "4. a straggler's evidence is read before its kill, and the kill follows the commit that cancels it", holds: evidenceBeforeKill },
  { law: "5. a run whose work is done ends without waiting for a clock", holds: endsWithItsWork },
  { law: "6. an agent is ended at its wall, and asked again when its wait is over", holds: agentsMeetTheirClocks },
  { law: "7. a gate opens on its check, on an answer and at its deadline", holds: gatesOpen },
  { law: "8. every record is a file in the run dir when the run is over", holds: recordsOnDisk },
  { law: "9. a round is judged by its own words, and not by those of the round before", holds: roundsAreToldApart },
  { law: "10. a record counts what every round of its child spent", holds: everyRoundIsReported },
  { law: "11. a check is the program that was judged, whatever lies in the run dir", holds: checksAreTheirOwn },
];
