import type { Graph, Node, NodeId } from "../grammar/types.ts";
import type { ChildLaunch } from "./adapter.ts";
import { receipted, type Proof } from "./declared-effects.ts";
import { batchEnded, cancelledItems, closeWindows as closeFanWindows, itemEnded, replenishableFans, startStep, type FanWaveCtx } from "./fan-wave.ts";
import { execInputOf } from "./exec-step.ts";
import { gateInputOf } from "./gate-step.ts";
import { wireStamps, withDefStamp, type WireNodes } from "./fingerprint.ts";
import { buildInputs } from "./inputs.ts";
import { agentLaunchOf } from "./route.ts";
import { plan, readView, type Action, type PlanCtx } from "./plan.ts";
import {
  addLive, checkpointUnchanged, decodeWave, dropLive, encodeWave, liveChildOf, liveNodeIds, spawnKeyOf,
  type ChildKey, type ModelSeat, type RunResult, type RunWave, type WaveState,
} from "./run-state.ts";
import { applyHarvestPolicy } from "./release.ts";
import { closerText, recordFrom, type NodeRecord, type Settled } from "./state.ts";

/** Where a run's bytes live, minted by the driver: the engine has no run dir of its own, so paths travel as strings. */
export type RunPaths = {
  readonly runDir: string;
  readonly nodeWorkDir: (node: NodeId, index: number | undefined) => string;
  readonly itemWorkDir: (node: Node, index: number) => string;
  readonly nodeRecordFile: (id: NodeId) => string;
  readonly memberRecordFile: (fan: NodeId, index: number) => string;
  readonly nodesDir: string;
};

export type RunStepCtx = Proof & {
  readonly nowMs: number;
  readonly maxAgents: number;
  readonly maxItemsPerNode: number;
  /** As the launcher froze them: fingerprints are over these bytes, not the typed model. */
  readonly wire: WireNodes;
  readonly paths: RunPaths;
  readonly seat: ModelSeat;
  readonly leftBy: FanWaveCtx["leftBy"];
  /** The live children that have had no seat yet. */
  readonly unstarted: ReadonlySet<string>;
};

/** One wake's working document: only what `stored` makes of it is persisted, so a wake that never commits spends no seat and starts
 * and ends nothing. */
type RunWake = {
  /** What is so by now. A child is in its live table from the moment the wake starts it. */
  readonly wave: WaveState;
  /** The children to start and the ones to end, in the order the wake decided them. */
  readonly start: { readonly key: ChildKey; readonly launch: ChildLaunch }[];
  readonly kill: ChildKey[];
  /** What each record this wake writes is stamped with. */
  readonly stamps: ReturnType<typeof wireStamps>;
  /** The document as the store held it, to tell a wake that decided nothing from one that moved it. */
  readonly before: RunWave;
  /** Set once the planner has closed the run. */
  finished?: RunResult;
};

/** The document one wake works on, over the checkpoint as the store holds it. */
export function runWake(cp: RunWave, graph: Graph, wire: WireNodes): RunWake {
  return { before: cp, wave: decodeWave(cp, graph), start: [], kill: [], stamps: wireStamps(wire) };
}

export function takeEnd(
  wake: RunWake, ctx: RunStepCtx, key: ChildKey,
  { settled, startedAtMs, endedAtMs }: { readonly settled: Settled; readonly startedAtMs?: number | undefined; readonly endedAtMs?: number | undefined },
): void {
  const child = wake.wave.live.get(key);
  if (child === undefined) return;
  if (child.kind === "item") {
    // The harness's own instants are the item's duration. No second clock is kept, so without the pair it is null.
    const ms = startedAtMs === undefined || endedAtMs === undefined ? null : endedAtMs - startedAtMs;
    itemEnded(wake.wave, fanCtx(wake, ctx), child, { settled, ms, endedAtMs });
  } else if (child.kind === "batch") {
    batchEnded(wake.wave, fanCtx(wake, ctx), child, settled);
  } else {
    const { stamp, efpOf } = wake.stamps;
    const record = child.kind === "gate"
      ? recordFrom(stamp(child.node.id), withDefStamp(settled, efpOf(child.node.id)))
      : child.kind === "exec" ? recordFrom(stamp(child.node.id), settled)
      // Nothing waits on the exit handler, so the policy does not reach it.
      : recordFrom(stamp(child.node.id), child.node.id === wake.wave.graph.on_exit ? settled : applyHarvestPolicy(child.node, settled));
    commitRecord(wake, ctx, child.node, record);
  }
  dropLive(wake.wave, child);
}

/** Ends the items an earlier wake cancelled and closes and opens fan windows, once per wake when every end is in:
 *  a window closed earlier would cancel an item that had answered. */
export function closeWindows(wake: RunWake, ctx: RunStepCtx): void {
  if (wake.wave.stopped === true) return;
  // They stay live until this wake is stored, so their fan-out closes a wake later, over files nobody still writes.
  wake.kill.push(...cancelledItems(wake.wave).map(({ childKey }) => childKey));
  closeFanWindows(wake.wave, fanCtx(wake, ctx));
}

/** `running` is what ran before: a fan-out this wake opened was given every lane it may have and is not offered again. */
export function planWave(wake: RunWake, ctx: RunStepCtx, running: ReadonlySet<NodeId> = liveNodeIds(wake.wave)): void {
  const { wave } = wake;
  const planCtx: PlanCtx = {
    wireNodes: ctx.wire,
    ...(wave.aborted === undefined ? {} : { aborted: wave.aborted }),
    ...(wave.abortedTail === undefined ? {} : { abortedTail: wave.abortedTail }),
    measure: ctx.measure, unkept: ctx.unkept,
    nodeRecordFile: ctx.paths.nodeRecordFile,
    cells: wave.cells,
    fanPlans: wave.plans,
    openRows: wave.rows,
    paid: wave.paid,
    ...(wave.stopped === undefined ? {} : { stopped: wave.stopped }),
    replenishable: replenishableFans(wave, fanCtx(wake, ctx), running),
  };
  const actions = plan(wave.graph, wave.records, liveNodeIds(wave), planCtx);
  for (const action of actions) planAction(wake, ctx, action);
  // A fan closes as its action is carried out, after the planner read the records: ask again for what it releases.
  if (actions.some((action) => action.kind === "spawnAgent" && wave.records.has(action.node.id))) planWave(wake, ctx, running);
}

/** The document this wake stores. Called once, when all is decided: what the wake ends leaves the live table here. */
export function stored(wake: RunWake): RunWave {
  for (const childKey of wake.kill) dropLive(wake.wave, { childKey });
  return encodeWave(wake.wave);
}

/** Whether the run wants another wake at once, asked once `after` is what `stored` made of this one. */
export function comesBack(wake: RunWake, after: RunWave): boolean {
  const { wave, kill } = wake;
  // A fan closes two wakes after its window: the next one ends what this one cancelled, and the one after that closes it.
  if (kill.length > 0 || cancelledItems(wave).length > 0) return true;
  if (wave.live.size > 0 || wave.drain.size > 0) return false;
  // A wake that stored nothing new, with nothing live and no instant to wait for, would be asked again for ever.
  if (checkpointUnchanged(wake.before, after)) throw new Error("the planner offered no action and nothing is live");
  return true;
}

function commitRecord(wake: RunWake, ctx: RunStepCtx, node: Node, record: NodeRecord): void {
  wake.wave.records.set(node.id, receipted(node, record, ctx));
}

/** Starts a child. It joins the live table here, so nothing later in this wake offers its step or its seat again. */
function start(wake: RunWake, key: ChildKey, launch: ChildLaunch): void {
  wake.start.push({ key, launch });
  addLive(wake.wave, liveChildOf(key, wake.wave.graph));
}

function planAction(wake: RunWake, ctx: RunStepCtx, action: Action): void {
  switch (action.kind) {
    case "commit":
      wake.wave.records.set(action.node.id, action.record);
      return;
    case "flagAbort":
      if (wake.wave.aborted === undefined) {
        wake.wave.aborted = closerText(action.closer);
        wake.wave.abortedTail = new Set(action.tail);
      }
      return;
    case "spawnAgent": {
      const record = startStep(wake.wave, fanCtx(wake, ctx), action);
      if (record !== undefined) commitRecord(wake, ctx, action.node, record);
      return;
    }
    case "spawnGate":
      start(wake, spawnKeyOf(action.node.id, 0), { kind: "gate", input: gateInputOf(action.node, ctx.paths.runDir) });
      return;
    case "spawnExec":
      // It takes no seat. But as many commands as agents may run at a time, or a wide graph starts them all at once.
      if ([...wake.wave.live.values()].filter(({ kind }) => kind === "exec").length < ctx.maxAgents) {
        start(wake, spawnKeyOf(action.node.id, 0), { kind: "exec", input: execInputOf(action.node, ctx.paths.runDir) });
      }
      return;
    case "finish":
      // The records of a result are those of the document that is stored with it, so `wakeRun` puts them in.
      wake.finished = { verdict: action.verdict, records: {}, ...(action.closer === undefined ? {} : { closer: action.closer }) };
      return;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function fanCtx(wake: RunWake, ctx: RunStepCtx): FanWaveCtx {
  const { graph, records } = wake.wave;
  const { runDir, nodeWorkDir, nodeRecordFile, memberRecordFile, nodesDir } = ctx.paths;
  return {
    nowMs: ctx.nowMs, maxAgents: ctx.maxAgents, maxItemsPerNode: ctx.maxItemsPerNode, leftBy: ctx.leftBy,
    start: (node, index, goal, inputs) => {
      const input = agentLaunchOf(node, { runDir, goal, workDir: nodeWorkDir(node.id, index), inputs }, ctx.seat);
      start(wake, spawnKeyOf(node.id, index ?? 0), { kind: "agent", input });
    },
    withdraw: ({ childKey }) => {
      if (!ctx.unstarted.has(childKey)) return false;
      wake.kill.push(childKey);
      dropLive(wake.wave, { childKey });
      return true;
    },
    stamp: wake.stamps.stamp,
    partnerInputs: (partner) => buildInputs(partner, { graph, records, outputs: readView(graph.nodes, records).outputs, nodeRecordFile }),
    memberRecordFile, nodesDir,
  };
}
