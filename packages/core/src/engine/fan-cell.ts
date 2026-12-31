import { AUTO_INPUTS_CAP, capCodePoints, truncationMarkers, type Inputs } from "./inputs.ts";
import { cancelledItemRow, itemClass, itemMs, itemOutput, itemStatus, type FanoutItem } from "./fanout.ts";
import { served, servedOf, wireName, type ErrorClass, type NodeStatus, type Settled } from "./state.ts";
import type { AgentNode, JsonObject, JsonValue, Node, NodeId } from "../grammar/types.ts";

// A succeeded row carries `error_class: null`, not an absent key: the published trace sees the null.
type BatchFinal = {
  readonly batch: number;
  readonly items: readonly number[];
  readonly status: NodeStatus;
  readonly error_class?: ErrorClass | null;
  readonly claimed_consolidated?: number;
  // The route this batch's answer came back on; absent for a row written before it or one that never reached a seat.
  readonly served_model?: string;
  readonly served_provider?: string;
  /** What it metered, in how many attempts; both absent when that was nothing. No tally shows them. */
  readonly spend?: number;
  readonly attempts?: number;
};

// What a batch answer claimed it consolidated: recorded, never believed; the tally counts from the ledger.
function claimedConsolidated(output: JsonValue | undefined): number | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const claim = (output as Readonly<Record<string, JsonValue>>)["consolidated"];
  return typeof claim === "number" && Number.isInteger(claim) && claim >= 0 ? claim : undefined;
}

export function cellTally(cell: Cell): JsonObject {
  const { dispatched, finals, inflight, pending: pendingBatch } = cell;
  const covered = new Set<number>();
  const batches: JsonValue[] = [];
  for (const row of [...finals].sort((a, b) => a.batch - b.batch)) {
    const items = row.items.filter((index) => Number.isInteger(index));
    if (served(row.status)) {
      for (const index of items) covered.add(index);
    }
    batches.push({
      batch: row.batch,
      items: [...items],
      status: row.status,
      [wireName("errorClass")]: row.error_class ?? null,
      ...servedOf(row),
      ...(row.claimed_consolidated === undefined
        || row.claimed_consolidated === (served(row.status) ? items.length : 0)
        ? {}
        : { claimed_consolidated: row.claimed_consolidated }),
    });
  }
  const missing: number[] = [];
  for (let index = 0; index < dispatched; index += 1) {
    if (!covered.has(index)) missing.push(index);
  }
  return {
    dispatched,
    consolidated: dispatched - missing.length,
    missing,
    open_inflight: inflight,
    pending_batch: [...pendingBatch],
    batches,
    verdict: missing.length === 0 && inflight === 0 && pendingBatch.length === 0
      ? "consolidated"
      : "consolidated_partial",
  };
}

type CellBatch = { readonly batch: number; readonly items: readonly number[] };

export type Cell = {
  readonly fan: NodeId;
  readonly partner: NodeId;
  readonly batch: number;
  readonly dispatched: number;
  readonly next: number;
  readonly pending: readonly number[];
  readonly planned: readonly CellBatch[];
  readonly finals: readonly BatchFinal[];
  readonly inflight: number;
  readonly inputs: string;
  readonly disabled: boolean;
};

function takeBatch(cell: Cell): { readonly cell: Cell; readonly flush: CellBatch } {
  const flush: CellBatch = { batch: cell.next, items: [...cell.pending] };
  return {
    cell: {
      ...cell,
      next: cell.next + 1,
      pending: [],
      planned: [...cell.planned, flush],
      inflight: cell.inflight + 1,
    },
    flush,
  };
}

function cellOnItem(cell: Cell, index: number, status: NodeStatus): {
  readonly cell: Cell;
  readonly flush: CellBatch | undefined;
} {
  // A cell that cannot dispatch holds nothing back: the tally names every item no batch answered for.
  if (cell.disabled || !served(status)) return { cell, flush: undefined };
  if (cell.pending.includes(index)
    || cell.planned.some((pair) => pair.items.includes(index))
    || cell.finals.some((final) => final.items.includes(index))) return { cell, flush: undefined };
  const held = { ...cell, pending: [...cell.pending, index] };
  if (held.pending.length < cell.batch) return { cell: held, flush: undefined };
  return takeBatch(held);
}

export function cellDrained(cell: Cell): boolean {
  return cell.inflight === 0 && cell.pending.length === 0;
}

function cellBatchFinal(cell: Cell, final: BatchFinal): Cell {
  return {
    ...cell,
    inflight: Math.max(0, cell.inflight - 1),
    finals: [...cell.finals, final],
  };
}

type BatchPayloadRow = {
  readonly index: number;
  readonly item: JsonValue;
  readonly status: Settled["status"];
  readonly error_class: ErrorClass | null;
  /** Measured duration in ms, or null when there is none (never-run, drain-cancelled, or an old record); the key is always present. */
  readonly ms: number | null;
  readonly output: JsonValue;
};

const ROW_OPEN = "[\n";
const ROW_JOIN = ",\n";
const ROW_CLOSE = "\n]";

/** The batch payload as its partner reads it: goal, header, rows under one fence, cut at `cap` code points with the cut rows'
 * record files named. */
function cellBatchPrompt(
  partnerGoal: string,
  batch: number,
  rows: readonly BatchPayloadRow[],
  cap: number,
  members: {
    readonly file: (itemIndex: number) => string;
    readonly dir: string;
  },
): string {
  const parts = rows.map((row) => ({
    row,
    slice: ` ${JSON.stringify(row, null, 1).replaceAll("\n", "\n ")}`,
  }));
  const body = `${ROW_OPEN}${parts.map((part) => part.slice).join(ROW_JOIN)}${ROW_CLOSE}`;
  const cut = capCodePoints(body, cap);
  let shown = body;
  let advice = "";
  if (cut.dropped > 0) {
    const paths: string[] = [];
    let at = ROW_OPEN.length;
    for (const part of parts) {
      at += part.slice.length;
      // The bracket that closes the rows counts as the last one's, so a cut always names a file.
      if (at > cut.kept.length || part === parts.at(-1)) paths.push(members.file(part.row.index));
      at += ROW_JOIN.length;
    }
    const joined = paths.join(", ");
    const dirForm = `${members.dir}(${String(paths.length)} records)`;
    const target = paths.length > 1 ? dirForm : joined;
    const markers = truncationMarkers(cut.dropped, target, "records");
    shown = `${cut.kept}${markers.inline}`;
    advice = `\n${markers.advice}`;
  }
  return `${partnerGoal}\n\n## Batch ${String(batch)} — ${String(rows.length)} finished fan-out members `
    + `(indices [${rows.map((row) => String(row.index)).join(", ")}])\n\`\`\`json\n${shown}\n\`\`\`${advice}`;
}

// Reads, not maps: both writes belong to the checkpoint, which is the wave's tables to write.
export type CellWave = {
  readonly cells: Map<NodeId, Cell>;
  readonly rowsOf: (fan: NodeId) => ReadonlyMap<number, FanoutItem>;
  readonly itemsOf: (fan: NodeId) => readonly JsonValue[];
  readonly nodeById: ReadonlyMap<NodeId, Node>;
  readonly partnerInputs: (partner: AgentNode) => Inputs;
  readonly memberRecordFile: (fan: NodeId, index: number) => string;
  readonly nodesDir: string;
};

// No wave seat, and no node record: its verdict is a row of the cell's ledger.
export type CellBatchChild = {
  readonly node: AgentNode;
  readonly batch: number;
  readonly goal: string;
  readonly inputs: string;
};

export function cellOpen(wave: CellWave, fan: AgentNode, dispatched: number): void {
  if (wave.cells.has(fan.id)) return;
  const partner = [...wave.nodeById.values()].find(
    (node) => node.type === "agent" && node.consolidate !== undefined && node.consolidate.from === fan.id,
  ) as AgentNode | undefined;
  if (partner === undefined) return;
  const inputs = wave.partnerInputs(partner);
  const declaredBatch = partner.consolidate?.batch;
  wave.cells.set(fan.id, {
    fan: fan.id,
    partner: partner.id,
    // A declared batch that is not a positive integer clamps to 1.
    batch: declaredBatch !== undefined && Number.isInteger(declaredBatch) && declaredBatch > 0 ? declaredBatch : 1,
    dispatched,
    next: 1,
    pending: [],
    planned: [],
    finals: [],
    inflight: 0,
    // Frozen here: every batch of one fan sees these same inputs.
    inputs: inputs.section,
    // A partner whose inputs could not be built has no cell, but its ledger is still written.
    disabled: inputs.error !== undefined,
  });
}

export function cellFold(wave: CellWave): readonly CellBatchChild[] {
  const owed: CellBatchChild[] = [];
  for (const [fanId, started] of [...wave.cells]) {
    let cell = started;
    for (const [index, row] of [...wave.rowsOf(fanId)].sort((a, b) => a[0] - b[0])) {
      const folded = cellOnItem(cell, index, itemStatus(row));
      cell = folded.cell;
      if (folded.flush !== undefined) owed.push(batchChild(wave, cell, folded.flush));
    }
    if (cell !== started) wave.cells.set(fanId, cell);
  }
  return owed;
}

// The open batch closes with its tail NAMED at the wave boundary, never dropped.
export function cellFlush(wave: CellWave, fan: NodeId): readonly CellBatchChild[] {
  const started = wave.cells.get(fan);
  if (started === undefined || started.pending.length === 0) return [];
  const flushed = takeBatch(started);
  wave.cells.set(fan, flushed.cell);
  return [batchChild(wave, flushed.cell, flushed.flush)];
}

// A dead batch fails its row; a verdict for a batch no ledger planned is not about this cell.
export function cellSettled(wave: CellWave, partner: NodeId, batch: number, disposed: Settled): void {
  const cell = [...wave.cells.values()].find(
    (each) => each.partner === partner && each.planned.some((pair) => pair.batch === batch));
  if (cell === undefined) return;
  const claimed = claimedConsolidated(disposed.output);
  wave.cells.set(cell.fan, cellBatchFinal(cell, {
    batch,
    items: cell.planned.find((pair) => pair.batch === batch)?.items ?? [],
    status: disposed.status,
    [wireName("errorClass")]: disposed.errorClass ?? null,
    ...servedOf(disposed),
    ...(disposed.spend === undefined ? {} : { spend: disposed.spend, attempts: disposed.attempts ?? 0 }),
    ...(claimed === undefined ? {} : { claimed_consolidated: claimed }),
  }));
}

function batchChild(wave: CellWave, cell: Cell, flush: CellBatch): CellBatchChild {
  const partner = wave.nodeById.get(cell.partner);
  if (partner === undefined || partner.type !== "agent") {
    throw new Error(`fan-cell: '${String(cell.partner)}' is no agent`);
  }
  const mine = wave.rowsOf(cell.fan);
  const items = wave.itemsOf(cell.fan);
  const rows: BatchPayloadRow[] = flush.items.map((index) => {
    const row: FanoutItem = mine.get(index) ?? cancelledItemRow(items[index] ?? null);
    return {
      index,
      item: row.item,
      status: itemStatus(row),
      [wireName("errorClass")]: itemClass(row) ?? null,
      ms: itemMs(row),
      output: itemOutput(row) ?? null,
    };
  });
  return {
    node: partner,
    batch: flush.batch,
    inputs: cell.inputs,
    goal: cellBatchPrompt(partner.goal ?? "", flush.batch, rows, AUTO_INPUTS_CAP, {
      file: (itemIndex) => wave.memberRecordFile(cell.fan, itemIndex),
      dir: wave.nodesDir,
    }),
  };
}
