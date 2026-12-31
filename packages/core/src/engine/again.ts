// A step that runs again is forgotten here as if it had never started, so the planner needs to know of none of this; what
// it had cost is kept, because a budget is the run's.
import { waitersOn } from "../grammar/graph-walk.ts";
import { toGraph } from "../grammar/parse.ts";
import { sortedPythonJson } from "../json.ts";
import type { Graph, JsonObject, NodeId } from "../grammar/types.ts";
import { wireNodesOf } from "./admit.ts";
import type { Cell } from "./fan-cell.ts";
import { settleChild } from "./children.ts";
import { closedRows, type FanoutItem, type FanoutRow } from "./fanout.ts";
import { defHash, wireStamps } from "./fingerprint.ts";
import { readView } from "./plan.ts";
import { fansOf } from "./resolve.ts";
import { decodeWave, encodeWave, liveChildOf, putRow, type ChildKey, type LiveChild, type Paid, type RunWave, type WaveState } from "./run-state.ts";
import { abortedBy, closerText, recordFrom, served, servedOf, type NodeRecord } from "./state.ts";

/** What a child that is still at work has metered by now. */
export type Spent = (child: ChildKey) => Paid;

/** A run with nothing at work, in which only `on_exit` still starts; what was at work leaves no record, so an amendment may start
 * it again. */
export function stopped(stored: RunWave, graph: Graph, spent: Spent): RunWave {
  const wave = decodeWave(stored, graph);
  for (const child of wave.live.values()) payLive(wave, child, spent);
  wave.drain.clear();
  return encodeWave(settled({ ...wave, live: new Map(), stopped: true }, []));
}

const KILLED = settleChild({ death: { kind: "killed" } });

/** A run in which nothing more of one step will start. The caller ends what of it is at work. */
export function cutShort(stored: RunWave, launched: JsonObject, id: NodeId): RunWave {
  const wave = decodeWave(stored, toGraph(launched));
  const plan = wave.plans.get(id);
  const atWork = new Set([...wave.live.values()].flatMap((child) => child.node.id === id ? ["index" in child ? child.index : 0] : []));
  if (plan !== undefined && !("fail" in plan)) {
    plan.items.forEach((item, index) => {
      if (wave.rows.get(id)?.has(index) !== true && !atWork.has(index)) putRow(wave, id, index, { kind: "child", item, ms: 0, attempts: 0, ...KILLED });
    });
  } else if (atWork.size === 0) wave.records.set(id, recordFrom(wireStamps(wireNodesOf(launched)).stamp(id), KILLED));
  for (const [fan, cell] of wave.cells) if (cell.partner === id) wave.cells.set(fan, { ...cell, disabled: true });
  return encodeWave(wave);
}

type Again = {
  readonly wave: RunWave;
  /** The steps that had left something, or were at work, and start over. */
  readonly again: readonly NodeId[];
};

/** A run that is over with every failed step, and every step skipped behind one, forgotten so its `when` may read true
 *  now; answered fan-out items stand unless `whole`. */
export function retried(stored: RunWave, graph: Graph, whole: boolean): Again {
  const wave = decodeWave(stored, graph);
  const { states } = readView(graph.nodes, wave.records);
  const fans = fansOf(graph.nodes);
  const again: NodeId[] = [];
  for (const [id, record] of [...wave.records]) {
    // An answer that a dying step left can read `done`: that step has not failed.
    if (record.status !== "failed" || states.get(id) === "done") continue;
    pay(wave, id, record);
    // Only the rows of a fan-out are its items'; another step may have answered with the same name.
    if (!whole && fans.has(id) && closedRows(record).some((row) => served(row.status))) reopen(wave, id, record, (row) => served(row.status));
    else {
      wave.records.delete(id);
      const cell = wave.cells.get(id);
      if (cell !== undefined) {
        payBatches(wave, cell);
        wave.cells.delete(id);
      }
    }
    again.push(id);
  }
  const behind = waitersOn(again, graph.nodes);
  for (const { id } of graph.nodes) {
    if (!behind.has(id) || wave.records.get(id)?.status !== "skipped") continue;
    wave.records.delete(id);
    again.push(id);
  }
  return { wave: encodeWave(settled(wave, again)), again };
}

export type Amended = Again & {
  /** The children to end: their step is gone, or its work is another. */
  readonly ended: readonly ChildKey[];
  /** The finished steps that nobody edited and that start over all the same, because one before them changed. */
  readonly discarded: readonly NodeId[];
  /** Steps put into the graph, whose definition changed, or taken out of it. */
  readonly added: readonly NodeId[];
  readonly changed: readonly NodeId[];
  readonly removed: readonly NodeId[];
  /** The fields of each changed step's definition that differ from the run's graph. */
  readonly changedFields: readonly { readonly step: NodeId; readonly fields: readonly string[] }[];
  /** The steps with a child still present whose definition stands; a receipt names only those that had started. */
  readonly keepRunning: readonly NodeId[];
  /** The finished steps whose result the amendment invalidates and starts again. */
  readonly invalidated: readonly { readonly step: NodeId; readonly status: string }[];
  /** The steps whose work the amendment sets against the new graph: added, changed, or behind one. */
  readonly affected: readonly NodeId[];
  /** Of a stopped run, which goes on now: the steps that have no result. Whether each gets to run is for the steps before it to say. */
  readonly pending: readonly NodeId[];
};

/** A run whose graph is `from` carried over to `to`: a step stands when its fingerprint, its own work and that of every
 *  step before it, is as it was. */
export function amended(stored: RunWave, from: JsonObject, to: JsonObject, spent: Spent): Amended {
  const graph = toGraph(to);
  const [old, now] = [wireNodesOf(from), wireNodesOf(to)];
  const [was, is] = [wireStamps(old), wireStamps(now)];
  const stands = (id: NodeId): boolean => old.has(id) && now.has(id) && was.efpOf(id) === is.efpOf(id);
  const wave = decodeWave(stored, toGraph(from));
  const sameNode = (id: NodeId): boolean => sortedPythonJson(old.get(id) as JsonObject) === sortedPythonJson(now.get(id) as JsonObject);

  const again = new Set<NodeId>();
  const discarded: NodeId[] = [];
  const invalidated: { readonly step: NodeId; readonly status: string }[] = [];
  for (const [id, record] of [...wave.records]) {
    if (stands(id)) continue;
    pay(wave, id, record);
    wave.records.delete(id);
    const [before, after] = [old.get(id), now.get(id)];
    if (after === undefined) continue;
    again.add(id);
    if (served(record.status)) {
      invalidated.push({ step: id, status: record.status });
      if (before !== undefined && defHash(before) === defHash(after)) discarded.push(id);
    }
  }
  const ended: ChildKey[] = [];
  const live = new Map<string, ReturnType<typeof liveChildOf>>();
  const keepRunning: NodeId[] = [];
  for (const [key, child] of wave.live) {
    if (stands(child.node.id)) {
      live.set(key, liveChildOf(child.childKey, graph));
      if (child.kind !== "gate" && !keepRunning.includes(child.node.id)) keepRunning.push(child.node.id);
    } else {
      ended.push(child.childKey);
      payLive(wave, child, spent);
      if (now.has(child.node.id)) again.add(child.node.id);
    }
  }
  // A fan-out that is open has no record, which would keep what its items cost; after a stop nothing of it is at work either.
  for (const [id, rows] of wave.rows) if (!stands(id)) {
    if (rows.size > 0 && now.has(id)) again.add(id);
    for (const row of rows.values()) if ("spend" in row) add(wave, id, { spend: row.spend ?? 0, attempts: row.attempts ?? 0 });
  }
  for (const table of [wave.rows, wave.plans, wave.drain]) for (const id of [...table.keys()]) if (!stands(id)) table.delete(id);
  for (const [fan, cell] of [...wave.cells]) {
    if (stands(fan) && stands(cell.partner)) continue;
    payBatches(wave, cell);
    wave.cells.delete(fan);
    // The new consolidate step wants the rows of a fan-out that may be over: its record is opened, and it closes again at once.
    const record = wave.records.get(fan);
    if (record !== undefined) {
      pay(wave, fan, record);
      reopen(wave, fan, record, () => true);
    }
  }
  const added = [...now.keys()].filter((id) => !old.has(id));
  const changed = [...now.keys()].filter((id) => old.has(id) && !sameNode(id));
  const removed = [...old.keys()].filter((id) => !now.has(id));
  const affected = [...now.keys()].filter((id) => !stands(id));
  const changedFields = changed.flatMap((id) => {
    const [before, after] = [old.get(id) as JsonObject, now.get(id) as JsonObject];
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => {
      const [was, is] = [before[key], after[key]];
      return (was === undefined) !== (is === undefined) || (was !== undefined && is !== undefined && sortedPythonJson(was) !== sortedPythonJson(is));
    }).sort();
    return fields.length === 0 ? [] : [{ step: id, fields }];
  });
  const pending = wave.stopped === true ? [...now.keys()].filter((id) => !wave.records.has(id)) : [];
  const { stopped: _flag, ...going } = wave;
  return {
    wave: encodeWave(settled({ ...going, graph, live }, [...old.keys()].filter((id) => !stands(id)))),
    again: [...again], ended, discarded, added, changed, removed, changedFields, keepRunning, invalidated, affected, pending,
  };
}

/** A fan-out that is over, back to the rows it keeps; the rest of its items start again. */
function reopen(wave: WaveState, id: NodeId, record: NodeRecord, keeps: (row: FanoutRow) => boolean): void {
  wave.records.delete(id);
  const rows = new Map<number, FanoutItem>();
  closedRows(record).forEach((row, index) => { if (keeps(row)) rows.set(index, itemOf(row)); });
  if (rows.size > 0) wave.rows.set(id, rows);
}

/** How long the item ran is not in its row, and neither is what it cost: the step's record had the sum. */
function itemOf({ item, status, error_class: errorClass, error, output, attempts, remaining, ...rest }: FanoutRow): FanoutItem {
  return {
    kind: "child", item, status, ms: null, ...servedOf(rest),
    ...(errorClass === undefined ? {} : { errorClass }), ...(error === undefined ? {} : { error }),
    ...(output === undefined ? {} : { output }), ...(attempts === undefined ? {} : { attempts }),
    ...(remaining === undefined ? {} : { remaining }),
  };
}

/** No batch is half dispatched, and the run is no longer aborted by a step that is gone (an abort by one that stands
 *  would die the same death). */
function settled(wave: WaveState, gone: readonly NodeId[]): WaveState {
  for (const [fan, cell] of wave.cells) if (!wave.records.has(cell.partner)) wave.cells.set(fan, idle(wave, cell));
  const { aborted, abortedTail: _tail, ...rest } = wave;
  return gone.some((id) => closerText(abortedBy(id)) === aborted) ? rest : wave;
}

/** A consolidate step that goes on: a batch that did not answer, and is not at work, gives its items back. */
function idle(wave: WaveState, cell: Cell): Cell {
  const running = new Set([...wave.live.values()].flatMap((child) => child.kind === "batch" && child.node.id === cell.partner ? [child.index] : []));
  const finals = cell.finals.filter(({ status }) => served(status));
  for (const { status, spend = 0, attempts = 0 } of cell.finals) if (!served(status)) add(wave, cell.partner, { spend, attempts });
  const kept = new Set([...running, ...finals.map(({ batch }) => batch)]);
  return { ...cell, finals, planned: cell.planned.filter(({ batch }) => kept.has(batch)), pending: running.size > 0 ? cell.pending : [], inflight: running.size };
}

function pay(wave: WaveState, id: NodeId, { spend = 0, attempts = 0 }: NodeRecord): void {
  add(wave, id, { spend, attempts });
}

/** No batch stands over answers that no longer exist: the cell goes, and what its batches spent stays, because a
 *  budget is the run's. */
function payBatches(wave: WaveState, cell: Cell): void {
  for (const { spend = 0, attempts = 0 } of cell.finals) add(wave, cell.partner, { spend, attempts });
}

/** Pays what a child at work has metered. An item that the quorum cancelled is at work beside its row for one wake, and the row has it. */
function payLive(wave: WaveState, child: LiveChild, spent: Spent): void {
  const row = "index" in child ? wave.rows.get(child.node.id)?.get(child.index) : undefined;
  if (row === undefined || !("spend" in row) || row.spend === undefined) add(wave, child.node.id, spent(child.childKey));
}

function add(wave: WaveState, id: NodeId, { spend, attempts }: Paid): void {
  if (spend === 0) return;
  const before = wave.paid.get(id) ?? { spend: 0, attempts: 0 };
  wave.paid.set(id, { spend: before.spend + spend, attempts: before.attempts + attempts });
}
