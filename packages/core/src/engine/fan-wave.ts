import { cellFlush, cellFold, cellOpen, cellSettled, type CellBatchChild, type CellWave } from "./fan-cell.ts";
import {
  childItemRow, drainCancelledItemRow, drainSeconds, fanoutRecord, refusedItemRow, servedRows,
  type CancelSnapshot, type FanoutItem, type FanoutPlan,
} from "./fanout.ts";
import type { Inputs } from "./inputs.ts";
import type { Action } from "./plan.ts";
import { liveItems, putRow, rowsOf, type LiveChild, type LiveItem, type WaveState } from "./run-state.ts";
import type { NodeRecord, RecordStamp, Settled } from "./state.ts";
import { secondsToMs } from "./time.ts";
import type { AgentNode, JsonValue, Node, NodeId } from "../grammar/types.ts";

export type FanWaveCtx = {
  readonly nowMs: number;
  readonly maxAgents: number;
  readonly maxItemsPerNode: number;
  /** What an item had said and left when its window closed on it. */
  readonly leftBy: (item: LiveItem) => CancelSnapshot;
  /** Starts an agent, an item of a fan-out or a batch. It is in the live table when this returns, and so is its seat. */
  readonly start: (node: AgentNode, index: number | undefined, goal: string, inputs: string) => void;
  /** Takes an item back that still waits for its first seat, as if it had not been started. False for one that has begun. */
  readonly withdraw: (item: LiveItem) => boolean;
  readonly stamp: (id: NodeId) => RecordStamp;
  readonly partnerInputs: (partner: AgentNode) => Inputs;
  readonly memberRecordFile: (fan: NodeId, index: number) => string;
  readonly nodesDir: string;
};

/** The list an open fan-out runs, stored by its first start. */
function openPlan(wave: WaveState, fan: NodeId): FanoutPlan | undefined {
  const plan = wave.plans.get(fan);
  return plan === undefined || "fail" in plan ? undefined : plan;
}

function itemsOf(wave: WaveState, fan: NodeId): readonly JsonValue[] {
  return openPlan(wave, fan)?.items ?? [];
}

function cellWave(wave: WaveState, ctx: FanWaveCtx): CellWave {
  return {
    cells: wave.cells,
    rowsOf: (fan) => rowsOf(wave, fan),
    itemsOf: (fan) => itemsOf(wave, fan),
    nodeById: new Map<NodeId, Node>(wave.graph.nodes.map((node) => [node.id, node])),
    partnerInputs: ctx.partnerInputs,
    memberRecordFile: ctx.memberRecordFile,
    nodesDir: ctx.nodesDir,
  };
}

function startBatches(ctx: FanWaveCtx, batches: readonly CellBatchChild[]): void {
  for (const { node, batch, goal, inputs } of batches) ctx.start(node, batch, goal, inputs);
}

/** An item ended; it owns its row when it ended before its window's deadline. `ms` is how long it ran, or null when unsaid. */
export function itemEnded(
  wave: WaveState, ctx: FanWaveCtx, item: LiveItem,
  { settled, ms, endedAtMs = ctx.nowMs }: { readonly settled: Settled; readonly ms: number | null; readonly endedAtMs?: number | undefined },
): void {
  const { node: { id }, index } = item;
  if (wave.rows.get(id)?.has(index) === true) return;
  if (endedAtMs >= (wave.drain.get(id)?.deadlineMs ?? Infinity)) cancel(wave, ctx, item);
  else putRow(wave, id, index, childItemRow(itemsOf(wave, id), index, settled, ms));
}

export function batchEnded(wave: WaveState, ctx: FanWaveCtx, { node, index }: LiveItem, settled: Settled): void {
  cellSettled(cellWave(wave, ctx), node.id, index, settled);
}

export function closeWindows(wave: WaveState, ctx: FanWaveCtx): void {
  for (const node of wave.graph.nodes) {
    const plan = openPlan(wave, node.id);
    if (node.type !== "agent" || plan === undefined) continue;
    const window = wave.drain.get(node.id);
    if (window !== undefined) {
      if (window.deadlineMs > ctx.nowMs) continue;
      for (const item of liveItems(wave, node.id)) if (!ctx.withdraw(item)) cancel(wave, ctx, item);
      wave.drain.delete(node.id);
      continue;
    }
    const rows = wave.rows.get(node.id);
    if (rows === undefined || !quorumMet(plan, rows)) continue;
    // It has had its window.
    if ([...rows.values()].some((row) => row.kind === "drain-cancelled")) continue;
    // With no window to wait on, only what had not started is withdrawn.
    const seconds = drainSeconds(node);
    if (seconds !== undefined) wave.drain.set(node.id, { deadlineMs: ctx.nowMs + secondsToMs(seconds) });
    else liveItems(wave, node.id).forEach(ctx.withdraw);
  }
  startBatches(ctx, cellFold(cellWave(wave, ctx)));
}

function quorumMet(plan: FanoutPlan, rows: ReadonlyMap<number, FanoutItem>): boolean {
  return plan.stopStartingAt !== undefined && servedRows(rows) >= plan.stopStartingAt;
}

/** The row says what the item had said by now, and the item stays live beside it (`cancelledItems`). */
function cancel(wave: WaveState, ctx: FanWaveCtx, item: LiveItem): void {
  const { node: { id }, index } = item;
  putRow(wave, id, index, drainCancelledItemRow(itemsOf(wave, id)[index] ?? null, ctx.leftBy(item)));
}

/** The items that still run beside the row that cancelled them: the row lands one store before the item ends. */
export function cancelledItems(wave: WaveState): readonly LiveItem[] {
  return [...wave.live.values()].filter((child): child is LiveItem => child.kind === "item" && wave.rows.get(child.node.id)?.has(child.index) === true);
}

// Seats a live child holds; a new kind of child does not compile until it is in here.
const SEATS: Record<LiveChild["kind"], 1 | 0> = { agent: 1, gate: 0, exec: 0, item: 1, batch: 0 };

function seatIsFree(wave: WaveState, ctx: FanWaveCtx): boolean {
  let held = 0;
  for (const child of wave.live.values()) held += SEATS[child.kind];
  return held < ctx.maxAgents;
}

/** The items of a fan-out that may start now, seats aside; only done rows count towards the quorum. */
function nextItems(wave: WaveState, ctx: FanWaveCtx, fan: NodeId, plan: FanoutPlan): readonly number[] {
  const rows = rowsOf(wave, fan);
  if (quorumMet(plan, rows) && (wave.drain.get(fan)?.deadlineMs ?? ctx.nowMs) <= ctx.nowMs) return [];
  const running = new Set(liveItems(wave, fan).map(({ index }) => index));
  return plan.items.map((_item, index) => index).filter((index) => !rows.has(index) && !running.has(index))
    .slice(0, Math.max(0, ctx.maxItemsPerNode - running.size));
}

export function replenishableFans(wave: WaveState, ctx: FanWaveCtx, running: ReadonlySet<NodeId>): ReadonlySet<NodeId> {
  return new Set([...running].filter((id) => {
    const plan = openPlan(wave, id);
    return plan !== undefined && nextItems(wave, ctx, id, plan).length > 0;
  }));
}

/** Starts what the planner offers, as far as the seats go; answers the record of a fan-out that is over. */
export function startStep(wave: WaveState, ctx: FanWaveCtx, action: Extract<Action, { readonly kind: "spawnAgent" }>): NodeRecord | undefined {
  const { node, items, inputs, fanout: plan, refused } = action;
  if (plan === undefined) {
    if (seatIsFree(wave, ctx)) ctx.start(node, undefined, items[0].goal, inputs);
    return undefined;
  }
  const { id } = node;
  wave.plans.set(id, plan);
  cellOpen(cellWave(wave, ctx), node, plan.total);
  const next = nextItems(wave, ctx, id, plan);
  if (next.length > 0 && refused !== undefined) {
    // Every item that has not started gets its row now, so the refusal stands whatever the running ones come to cost.
    const there = new Set([...rowsOf(wave, id).keys(), ...liveItems(wave, id).map(({ index }) => index)]);
    plan.items.forEach((item, index) => { if (!there.has(index)) putRow(wave, id, index, refusedItemRow(item, refused, id)); });
  } else {
    for (const { index, goal } of items) if (next.includes(index) && seatIsFree(wave, ctx)) ctx.start(node, index, goal, inputs);
  }
  if (liveItems(wave, id).length > 0 || nextItems(wave, ctx, id, plan).length > 0) return undefined;

  startBatches(ctx, cellFlush(cellWave(wave, ctx), id));
  const record = fanoutRecord(plan, ctx.stamp(id), rowsOf(wave, id));
  wave.rows.delete(id);
  wave.plans.delete(id);
  wave.drain.delete(id);
  return record;
}
