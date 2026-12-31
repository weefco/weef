import { graphErrorRow } from "../grammar/errors.ts";
import { bootLedgerErrors } from "../grammar/rules-ledger.ts";
import { toGraph } from "../grammar/parse.ts";
import type { AgentLaunch, AttemptCheckpoint, ChildLaunch } from "./adapter.ts";
import { wireNodesOf } from "./admit.ts";
import { closeLedger } from "./budget.ts";
import { interruptedError } from "./children.ts";
import { measureFiles, type Unkept } from "./declared-effects.ts";
import { metered, type Turn } from "./evidence.ts";
import type { StoredGate } from "./gate-step.ts";
import { stragglerEvidence, type Files } from "./harvest.ts";
import { readView } from "./plan.ts";
import { runFile, runPaths, type RunFile } from "./run-dir.ts";
import type { ChildKey, RunLaunch, RunResult, RunWave } from "./run-state.ts";
import { closeWindows, comesBack, planWave, runWake, stored, takeEnd, type RunStepCtx } from "./run-step.ts";
import type { Settled } from "./state.ts";
import { secondsToMs } from "./time.ts";

type RunHost = {
  /** Read once per wake, from the clock every instant the adapter reports is read from. */
  readonly nowMs: number;
  readonly files: Files;
  readonly unkept?: Unkept | undefined;
  /** Absolute. */
  readonly runDir: string;
};

/** The result of a run that is over before it starts: an artifact the graph's ledger declares is not the file it was. */
export function bootRefusal(graph: RunLaunch["graph"], files: Files): RunResult | undefined {
  const rows = bootLedgerErrors(graph, files.read);
  return rows.length === 0 ? undefined
    : { verdict: "pending", records: {}, closer: { kind: "crashed", detail: "ledger admission" }, error: rows.map(graphErrorRow).join("; ") };
}

/** How a child ended, with the instant it ended and not when that was seen; `lost` says why the harness ended it with no verdict. */
export type ChildEnd = {
  readonly startedAtMs?: number | undefined; readonly endedAtMs?: number | undefined;
  /** Its wall or a ceiling ended it, whatever it is then recorded as: it said nothing as it ended. */
  readonly cut?: boolean;
} & ({ readonly settled: Settled } | { readonly lost: string });

type RunSeen = {
  /** By child key, every live child that has ended. */
  readonly ends: Readonly<Record<string, ChildEnd>>;
  /** Everything a child had said when this wake looked. */
  readonly said: (key: ChildKey) => readonly Turn[];
  readonly attempts: (key: ChildKey) => number;
  /** The live children that had had no seat before this wake, and so were never asked. */
  readonly unstarted: ReadonlySet<string>;
};

type RunMove = {
  readonly wave: RunWave;
  /** To start in the same act as the store, in this order. */
  readonly start: readonly { readonly key: ChildKey; readonly launch: ChildLaunch }[];
  /** To end. A driver that dies before it has ended them and stored this move is asked again. */
  readonly kill: readonly ChildKey[];
  /** The one file of the run dir that no record holds: the budget ledger of a run that is over. */
  readonly ledger?: RunFile;
  /** Every instant this run still waits for, earliest first: wake at the first if no child ends before, and with none only a
   * child's end wakes it. */
  readonly deadlinesMs: readonly number[];
  /** Wake it again at once: this wake moved the checkpoint and the next one reads it. */
  readonly again: boolean;
  /** The run is over. */
  readonly result?: RunResult;
};

const BUDGET_LEDGER = "budget_ledger.json";

export function wakeRun(launch: Omit<RunLaunch, "v">, wave: RunWave, seen: RunSeen, host: RunHost): RunMove {
  const graph = toGraph(launch.graph);
  const wire = wireNodesOf(launch.graph);
  const wake = runWake(wave, graph, wire);
  const paths = runPaths(host.runDir);
  const ctx: RunStepCtx = {
    nowMs: host.nowMs, maxAgents: launch.widths.concurrency, maxItemsPerNode: launch.widths.item_concurrency,
    wire, paths, seat: launch.model, unstarted: seen.unstarted,
    measure: (node) => measureFiles(node, host.files.read), unkept: host.unkept ?? (() => undefined),
    leftBy: ({ node, index, childKey }) => {
      // An item that ended in time has its row, so one that has ended here came late, with a last reply unless it was cut.
      const end = seen.ends[childKey];
      const answeredLate = end !== undefined && end.cut !== true;
      const said = seen.said(childKey);
      return {
        ...stragglerEvidence(said, answeredLate), workFiles: host.files.count(paths.itemWorkDir(node, index)),
        spend: metered({}, said).spend, attempts: seen.attempts(childKey),
      };
    },
  };

  // Every end before the plan: one made earlier would close a fan whose last answers have not been folded.
  for (const key of [...wake.wave.live.keys()] as ChildKey[]) {
    const end = seen.ends[key];
    if (end === undefined) continue;
    const settled: Settled = "settled" in end ? end.settled
      : { status: "failed", errorClass: "crashed", error: interruptedError(end.lost) };
    takeEnd(wake, ctx, key, { settled, startedAtMs: end.startedAtMs, endedAtMs: end.endedAtMs });
  }
  closeWindows(wake, ctx);
  planWave(wake, ctx);
  const next = stored(wake);

  const { start, kill } = wake;
  if (wake.finished === undefined) {
    const deadlinesMs = [...wake.wave.drain.values()].map((window) => window.deadlineMs).sort((one, other) => one - other);
    return { wave: next, start, kill, deadlinesMs, again: comesBack(wake, next) };
  }
  const { records } = wake.wave;
  const closing = closeLedger(records, readView(graph.nodes, records).states);
  const ledger = closing === undefined ? undefined : runFile(BUDGET_LEDGER, closing);
  return {
    wave: next, start, kill, ...(ledger === undefined ? {} : { ledger }),
    deadlinesMs: [], again: false, result: { ...wake.finished, records: next.records },
  };
}

export function openWave(): RunWave {
  return { records: {}, live: [], rows: {}, drain: {}, cells: {} };
}

/** Its wall is counted from `nowMs`. */
export function openAgent(launch: AgentLaunch, nowMs: number): AttemptCheckpoint {
  return {
    deadlineMs: nowMs + secondsToMs(launch.wallS), retried: false, attempts: 1,
    transientRetries: 0, boundedRetries: 0, resumed: 0, attemptStartedMs: nowMs, waiting: "round",
  };
}

export function openGate(): StoredGate {
  return { held: "ask" };
}
