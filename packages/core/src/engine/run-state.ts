// A run's launch, written once, and its state: one document a wake decodes once and encodes once into the commit.

import type { GateProgram } from "../grammar/edges.ts";
import type { OwnerCaps } from "../grammar/env.ts";
import { laneWidths, type LaneWidths } from "../grammar/laws.ts";
import { childKeyOf, nodeId } from "../grammar/wire.ts";
import type { AgentNode, ExecNode, GateNode, Graph, JsonObject, JsonValue, NodeId } from "../grammar/types.ts";
import { isJsonObject } from "../json.ts";
import type { Cell } from "./fan-cell.ts";
import type { FanoutItem, FanoutResolution } from "./fanout.ts";
import {
  parseErrorClass, type DriverCloser, type NodeRecord, type RunAborted, type Verdict,
} from "./state.ts";

/** The version of every document core writes: the launch and the state of a run, an agent and a gate. */
export const STORED_VERSION = 11;

/** The oldest version this build reads: every one from here to its own, and no other. Version 9 added the revision that a
 *  command left to its receipt, version 10 the words of the replies in it, and version 11 why an agent waits to be asked again. */
const OLDEST_READ = 8;

/** A stored document that core refuses to read: its bytes are not a document this build can trust. */
export class UnreadableDocument extends Error {
  override readonly name = "UnreadableDocument";
}

/** Who wrote a stored document this build cannot read, from the `v` it carries, or nothing for one it can. */
export function unreadableFrom(v: unknown): string | undefined {
  if (Number.isInteger(v) && (v as number) >= OLDEST_READ && (v as number) <= STORED_VERSION) return undefined;
  return typeof v === "number" && v > STORED_VERSION ? "a newer weef" : "an older weef";
}

declare const childKeySlot: unique symbol;

/** A child's name, minted by the engine when it asks for one and never read back from the harness;
 *  `childKeyOf` in `src/grammar/wire.ts` applies the brand. */
export type ChildKey = string & { readonly [childKeySlot]: true };

/** A record never names its own node id, so the stored table's key is the only place it lives. */
export type RunRecords = Partial<Record<NodeId, NodeRecord>>;

/** A miss answers `undefined` and the call site's stated fallback stands; every entry goes through
 *  `recordEntry`. */
export function asRunRecords(checkpoint: JsonValue | undefined): RunRecords | undefined {
  if (!isJsonObject(checkpoint) || !isJsonObject(checkpoint["records"])) return undefined;
  const records: RunRecords = {};
  for (const [id, entry] of Object.entries(checkpoint["records"])) {
    if (entry !== undefined) records[nodeId(id)] = recordEntry(id, entry);
  }
  return records;
}

/** The live children's keys, in the order they were started: `<node>#<index>`, index 0 for a plain
 *  agent, a gate and a command. */
type RunLive = readonly ChildKey[];

/** A row key is a decimal item index, so this cannot be one. */
const FAN_PLAN_KEY = "fanPlan";

type FanPlanSlot = { readonly [key in typeof FAN_PLAN_KEY]?: FanPlanWire };

/** One fan's rows and the resolution they are counted against, in ONE entry, committed together. */
type FanRowEntry = Partial<Record<string, FanoutItem | FanPlanWire>> & Partial<FanPlanSlot>;

type RunRows = Partial<Record<NodeId, FanRowEntry>>;

function fanPlanSlot(plan: FanoutResolution): FanPlanSlot {
  return { [FAN_PLAN_KEY]: writeFanPlan(plan) };
}

/** Item rows carry a `kind` and a resolution carries none, so the value's own shape decides which
 *  fact it is. */
function isFanPlan(value: FanoutItem | FanPlanWire): value is FanPlanWire {
  return !("kind" in value);
}

/** The deadline each QUORUM MOMENT armed, and nothing else. */
type RunDrain = Partial<Record<NodeId, DrainWindow>>;

/** The cell's wave facts — the consolidate ledger and its batch book — which a resume re-reads. */
type RunCells = Partial<Record<NodeId, Cell>>;

/** What the earlier lives of a step metered, once it has started over: its record is gone. */
export type Paid = { readonly spend: number; readonly attempts: number };

/** A run's seat as the store holds it, in `providers.ts`'s `ModelRef` spelling. */
export type ModelSeat = {
  readonly provider: string;
  readonly modelId: string;
};

/** What a launch fixes for the life of a run, written once before the run's state. */
export type RunLaunch = {
  readonly v: typeof STORED_VERSION;
  /** The graph as it was submitted: fingerprints are over these bytes, and every wake parses them again. */
  readonly graph: JsonObject;
  /** The files the door judged for the programs that checks name by a bare name. Absent when no check does. */
  readonly programs?: readonly GateProgram[];
  readonly model: ModelSeat;
  /** How many children, and how many items of one fan, may run at once. */
  readonly widths: LaneWidths;
  /** How many rounds lost with their harness one agent may be asked again; `null` is unbounded, because
   *  `Infinity` has no JSON. */
  readonly restartLimit: number | null;
};

export function runLaunch(
  { graph, programs = [] }: { readonly graph: JsonObject; readonly programs?: RunLaunch["programs"] | undefined },
  host: { readonly model: ModelSeat; readonly caps: OwnerCaps; readonly restartLimit: number },
): RunLaunch {
  const { provider, modelId } = host.model;
  return {
    v: STORED_VERSION, graph, model: { provider, modelId }, widths: laneWidths(graph, host.caps),
    restartLimit: Number.isFinite(host.restartLimit) ? host.restartLimit : null,
    ...(programs.length === 0 ? {} : { programs }),
  };
}

/** Asks only whether the bytes are a launch document; which version wrote them is `unreadableFrom`'s question. */
export function asRunInput(value: JsonValue | undefined): RunLaunch | undefined {
  return isJsonObject(value) && isRunLaunch(value) ? value : undefined;
}

function isRunLaunch(value: JsonObject): value is RunLaunch & JsonObject {
  return isJsonObject(value["graph"]);
}

/** One entry of the rows table carries two model tables, so the counts there and here differ. */
export type RunWave = {
  readonly records: RunRecords;
  readonly live: RunLive;
  readonly rows: RunRows;
  /** The first `on_fail: abort` death to flag this run, once any has. */
  readonly aborted?: RunAborted;
  /** The agent lanes the aborting wave had already admitted, in launch order: a wake under the flag
   *  launches no agent that is not in here. */
  readonly abortedTail?: readonly NodeId[];
  /** Its owner has stopped it: only `on_exit` still starts. */
  readonly stopped?: true;
  readonly drain: RunDrain;
  readonly cells: RunCells;
  /** Absent until a step that had cost something starts over. */
  readonly paid?: Partial<Record<NodeId, Paid>>;
};

export type RunResult = {
  /** One of the four `Verdict` words, or `pending` for a run the driver closed before it wrote any state. */
  readonly verdict: Verdict | "pending";
  readonly records: RunRecords;
  /** How this run ended; absent means the read model says the ending its own facts justify. */
  readonly closer?: DriverCloser;
  /** The detail behind a refusal that closed the run before a node died. */
  readonly error?: string;
};

/** A `batch` is a consolidate cell's child on its PARTNER's seat, keyed at the batch number, whose
 *  verdict is a row of the cell's ledger rather than a record of its own. */
export type LiveChild =
  | { readonly kind: "agent"; readonly node: AgentNode; readonly childKey: ChildKey }
  | { readonly kind: "gate"; readonly node: GateNode; readonly childKey: ChildKey }
  | { readonly kind: "exec"; readonly node: ExecNode; readonly childKey: ChildKey }
  | { readonly kind: "item"; readonly node: AgentNode; readonly index: number; readonly childKey: ChildKey }
  | { readonly kind: "batch"; readonly node: AgentNode; readonly index: number; readonly childKey: ChildKey };

export type LiveItem = Extract<LiveChild, { readonly kind: "item" | "batch" }>;

/** Open-or-closed is not a state the window carries: it is the deadline read against the instant a wake
 *  asks. */
export type DrainWindow = { readonly deadlineMs: number };

export type WaveState = {
  readonly graph: Graph;
  readonly records: Map<NodeId, NodeRecord>;
  /** A child is in it from the moment a wake starts it until the wake that takes its end or ends it; it
   *  iterates in the order the children were started, and is stored in that order. */
  readonly live: Map<string, LiveChild>;
  /** Every inner map holds at least one row: a fan with no landed row holds no entry. */
  readonly rows: Map<NodeId, Map<number, FanoutItem>>;
  /** The list each open fan-out runs, from its first start to its close: its rows are numbered against
   *  this one. */
  readonly plans: Map<NodeId, FanoutResolution>;
  readonly drain: Map<NodeId, DrainWindow>;
  readonly cells: Map<NodeId, Cell>;
  readonly paid: Map<NodeId, Paid>;
  aborted?: RunAborted;
  /** `abortedTail` as membership, so the planner asks one question per step it might launch. */
  abortedTail?: ReadonlySet<NodeId>;
  readonly stopped?: true;
};

/** `<node>#<index>` — one key per spawn, so a fan-out needs no second map. The node half is read
 *  through the same mint a gate's key gets. */
export function spawnKeyOf(node: NodeId, index: number): ChildKey {
  // The brand is on the node half, and a decimal index cannot introduce the separator a second time.
  return `${childKeyOf<ChildKey>(node)}#${String(index)}` as ChildKey;
}

/** Values may read absent, which is how the store's optional-valued tables arrive. */
type WireTable<W> = Readonly<Record<string, W | undefined>>;

/** `fromEntry` gets the graph because a stored key names a node and the decoded model carries the
 *  node itself. */
type TableCodec<K, V, W> = {
  readonly toKey: (key: K) => string;
  readonly toValue: (value: V) => W;
  readonly fromEntry: (rawKey: string, rawValue: W, graph: Graph) => readonly [K, V];
};

function readTable<K, V, W>(codec: TableCodec<K, V, W>, raw: WireTable<W>, graph: Graph): Map<K, V> {
  const out = new Map<K, V>();
  for (const [rawKey, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out.set(...codec.fromEntry(rawKey, value, graph));
  }
  return out;
}

function writeTable<K, V, W>(codec: TableCodec<K, V, W>, map: ReadonlyMap<K, V>): { [key: string]: W } {
  const out: { [key: string]: W } = {};
  for (const [key, value] of map) {
    out[codec.toKey(key)] = codec.toValue(value);
  }
  return out;
}

function admitClassWord(where: string, field: "errorClass" | "caughtErrorClass",
                        word: JsonValue | undefined): void {
  if (word === undefined || word === null) return;
  if (parseErrorClass(word) === undefined) {
    throw recordRefusal(where, `whose ${field} is not one of ours: ${shown(word)}`);
  }
}

/** A stored entry, checked and only then called a record: a class word outside `ERROR_CLASSES` would decide
 *  the laws by its letters alone. The status word is NOT asked here: one outside the four reads `pending`
 *  and is re-driven by `readView` in `plan.ts`, so refusing it would brick a run the read model recovers. */
function recordEntry(where: string, stored: unknown): NodeRecord {
  if (!isJsonObject(stored)) throw recordRefusal(where, `which is no record at all: ${shown(stored)}`);
  admitClassWord(where, "errorClass", stored["errorClass"]);
  admitClassWord(where, "caughtErrorClass", stored["caughtErrorClass"]);
  return stored as NodeRecord;
}

/** How the store's bytes read inside a refusal: quoted when they spell a word. */
function shown(word: unknown): string {
  return word === undefined ? "nothing" : typeof word === "string" ? `'${word}'` : String(word);
}

function recordRefusal(where: string, fact: string): Error {
  return new UnreadableDocument(`the checkpoint holds a record of '${where}' ${fact}`);
}

const RECORDS: TableCodec<NodeId, NodeRecord, NodeRecord> = {
  toKey: (id) => id,
  toValue: (record) => record,
  fromEntry: (rawKey, stored) => [nodeId(rawKey), recordEntry(rawKey, stored)],
};

/** A batch counter decides no law by its spelling, so the ledger needs no translation. */
const CELLS: TableCodec<NodeId, Cell, Cell> = {
  toKey: (id) => id,
  toValue: (cell) => cell,
  fromEntry: (rawKey, cell) => [nodeId(rawKey), cell],
};

const PAID: TableCodec<NodeId, Paid, Paid> = {
  toKey: (id) => id,
  toValue: (paid) => paid,
  fromEntry: (rawKey, paid) => [nodeId(rawKey), paid],
};

const ITEM_ROWS: TableCodec<number, FanoutItem, FanoutItem> = {
  toKey: (index) => String(index),
  toValue: (row) => row,
  fromEntry: (rawKey, row) => [Number(rawKey), row],
};

/** The race bar is written or omitted, never stored as `undefined`. */
type FanPlanWire = {
  readonly total: number;
  readonly stopStartingAt?: number;
  readonly items: readonly JsonValue[];
};

/** An entry with no items is the recorded no-list answer (`fail`), so a fan once found empty is not
 *  re-resolved on resume. */
function readFanPlan(value: FanPlanWire): FanoutResolution {
  if (value.items.length === 0) return { fail: "fanout_empty" };
  return { total: value.total, stopStartingAt: value.stopStartingAt, items: value.items };
}

/** Written in `fanoutPlan`'s own field order; a no-list answer writes as the plan over no items. */
function writeFanPlan(resolution: FanoutResolution): FanPlanWire {
  if ("fail" in resolution) return { total: 0, items: [] };
  return {
    total: resolution.total,
    ...(resolution.stopStartingAt === undefined ? {} : { stopStartingAt: resolution.stopStartingAt }),
    items: [...resolution.items],
  };
}

/** An entry whose bytes hold neither rows nor a resolution decodes to no entry at all. */
function readFanRowEntry(raw: FanRowEntry, graph: Graph): readonly [Map<number, FanoutItem>, FanoutResolution | undefined] {
  const rows: { [index: string]: FanoutItem } = {};
  let plan: FanoutResolution | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (isFanPlan(value)) { plan = readFanPlan(value); continue; }
    rows[key] = value;
  }
  return [readTable(ITEM_ROWS, rows, graph), plan];
}

const DRAIN: TableCodec<NodeId, DrainWindow, DrainWindow> = {
  toKey: (id) => id,
  toValue: (window) => window,
  fromEntry: (rawKey, window) => [nodeId(rawKey), window],
};

/** One live child from its key: the key plus the graph's own node decide the kind. */
export function liveChildOf(childKey: ChildKey, graph: Graph): LiveChild {
  const hash = childKey.lastIndexOf("#");
  const id = nodeId(hash < 0 ? childKey : childKey.slice(0, hash));
  const index = hash < 0 ? 0 : Number(childKey.slice(hash + 1));
  const node = graph.nodes.find((each) => each.id === id);
  if (node === undefined) throw new UnreadableDocument(`the checkpoint holds '${String(id)}', which the graph does not`);
  if (node.type === "gate") return { kind: "gate", node, childKey };
  if (node.type === "exec") return { kind: "exec", node, childKey };
  if (node.type === "agent") {
    if (node.fanout !== undefined) return { kind: "item", node, index, childKey };
    if (node.consolidate !== undefined) return { kind: "batch", node, index, childKey };
    return { kind: "agent", node, childKey };
  }
  throw new UnreadableDocument(`the checkpoint holds a child of '${String(id)}', a ${node.type} node, which owns none`);
}

type MutableWave = { -readonly [P in keyof WaveState]?: WaveState[P] };
type MutableRunWave = { -readonly [P in keyof RunWave]?: RunWave[P] };

type WaveTable = {
  readonly field: keyof WaveState & keyof RunWave;
  readonly decode: (into: MutableWave, stored: RunWave, graph: Graph) => void;
  readonly encode: (into: MutableRunWave, wave: WaveState) => void;
};

/** The checkpoint enumerated once, in the field order the store holds: a byte contract held by
 *  `packages/core/test/checkpoint-laws.test.ts`. */
const WAVE_TABLES = [
  {
    field: "records",
    decode: (into, stored, graph) => { into.records = readTable(RECORDS, stored.records, graph); },
    encode: (into, wave) => { into.records = writeTable(RECORDS, wave.records); },
  },
  {
    field: "live",
    decode: (into, stored, graph) => { into.live = new Map(stored.live.map((key) => [key, liveChildOf(key, graph)])); },
    encode: (into, wave) => { into.live = [...wave.live.keys()] as ChildKey[]; },
  },
  {
    // The one slot that fills two model tables: an entry is written when it has a row OR a plan.
    field: "rows",
    decode: (into, stored, graph) => {
      const rows = new Map<NodeId, Map<number, FanoutItem>>();
      const plans = new Map<NodeId, FanoutResolution>();
      for (const [rawKey, entry] of Object.entries(stored.rows)) {
        if (entry === undefined) continue;
        const [mine, plan] = readFanRowEntry(entry, graph);
        if (mine.size > 0) rows.set(nodeId(rawKey), mine);
        if (plan !== undefined) plans.set(nodeId(rawKey), plan);
      }
      into.rows = rows;
      into.plans = plans;
    },
    encode: (into, wave) => {
      const out: { [key: string]: FanRowEntry } = {};
      for (const [fan, mine] of wave.rows) {
        const plan = wave.plans.get(fan);
        if (mine.size === 0 && plan === undefined) continue;
        out[fan] = {
          ...writeTable(ITEM_ROWS, mine),
          ...(plan === undefined ? {} : fanPlanSlot(plan)),
        };
      }
      for (const [fan, plan] of wave.plans) {
        if (out[fan] === undefined) out[fan] = fanPlanSlot(plan);
      }
      into.rows = out;
    },
  },
  {
    field: "aborted",
    decode: (into, stored) => { if (stored.aborted !== undefined) into.aborted = stored.aborted; },
    encode: (into, wave) => { if (wave.aborted !== undefined) into.aborted = wave.aborted; },
  },
  {
    // The order it was admitted in is the order the wave launched it in; a set has no wire shape.
    field: "abortedTail",
    decode: (into, stored) => {
      if (stored.abortedTail !== undefined) into.abortedTail = new Set(stored.abortedTail);
    },
    encode: (into, wave) => {
      if (wave.abortedTail !== undefined) into.abortedTail = [...wave.abortedTail];
    },
  },
  {
    field: "stopped",
    decode: (into, stored) => { if (stored.stopped !== undefined) into.stopped = stored.stopped; },
    encode: (into, wave) => { if (wave.stopped !== undefined) into.stopped = wave.stopped; },
  },
  {
    field: "drain",
    decode: (into, stored, graph) => { into.drain = readTable(DRAIN, stored.drain, graph); },
    encode: (into, wave) => { into.drain = writeTable(DRAIN, wave.drain); },
  },
  {
    field: "cells",
    decode: (into, stored, graph) => { into.cells = readTable(CELLS, stored.cells, graph); },
    encode: (into, wave) => { into.cells = writeTable(CELLS, wave.cells); },
  },
  {
    field: "paid",
    decode: (into, stored, graph) => { into.paid = readTable(PAID, stored.paid ?? {}, graph); },
    encode: (into, wave) => { if (wave.paid.size > 0) into.paid = writeTable(PAID, wave.paid); },
  },
] as const satisfies readonly WaveTable[];

/** The fan resolutions ride inside the rows slot's own entry, with a slot and no field to name. */
type Unslotted = Exclude<keyof RunWave | keyof WaveState,
  "graph" | "plans" | (typeof WAVE_TABLES)[number]["field"]>;

/** A `boolean` while the list covers the checkpoint; a field that joins without joining the list makes
 *  the guard stop compiling with an error that names the field. */
type GuardSeesEveryTable = [Unslotted] extends [never] ? boolean : ["WAVE_TABLES carries no slot for", Unslotted];

/** Holds the assertion of the type above; an unreferenced local would be a compile error of its own. */
const _WAVE_TABLES_COVER_EVERY_FIELD: GuardSeesEveryTable = true;
void _WAVE_TABLES_COVER_EVERY_FIELD;

export function decodeWave(stored: RunWave, graph: Graph): WaveState {
  const wave: MutableWave = { graph };
  for (const table of WAVE_TABLES) table.decode(wave, stored, graph);
  // Every field was written by a slot above, so the filled builder IS the model.
  return wave as WaveState;
}

/** Encoded once per commit, in `WAVE_TABLES`' order; a table that holds nothing encodes empty. */
export function encodeWave(wave: WaveState): RunWave {
  const stored: MutableRunWave = {};
  for (const table of WAVE_TABLES) table.encode(stored, wave);
  return stored as RunWave;
}

/** Whether a wake left the checkpoint byte-for-byte as it found it: a field no death has written yet
 *  compares as `null`, the same answer an empty table gives. */
export function checkpointUnchanged(before: RunWave, after: RunWave): boolean {
  return WAVE_TABLES.every((table) =>
    JSON.stringify(after[table.field] ?? null) === JSON.stringify(before[table.field] ?? null));
}

type LiveTable = Pick<WaveState, "live">;
type RowTable = Pick<WaveState, "rows">;

export function addLive(live: LiveTable, child: LiveChild): void {
  live.live.set(child.childKey, child);
}

/** The item rows one fan already holds, created on the first row that lands. */
export function rowsOf(rows: RowTable, fan: NodeId): Map<number, FanoutItem> {
  const mine = rows.rows.get(fan);
  if (mine !== undefined) return mine;
  const fresh = new Map<number, FanoutItem>();
  rows.rows.set(fan, fresh);
  return fresh;
}

/** A fan's entry appears with its first row, and never as an empty table. */
export function putRow(rows: RowTable, fan: NodeId, index: number, row: FanoutItem): void {
  rowsOf(rows, fan).set(index, row);
}

export function liveItems(live: LiveTable, fan: NodeId): readonly LiveItem[] {
  const out: LiveItem[] = [];
  for (const child of live.live.values()) {
    if ((child.kind === "item" || child.kind === "batch") && child.node.id === fan) out.push(child);
  }
  return out;
}

export function liveNodeIds(live: LiveTable): Set<NodeId> {
  const out = new Set<NodeId>();
  for (const child of live.live.values()) out.add(child.node.id);
  return out;
}

export function dropLive(live: LiveTable, { childKey }: Pick<LiveChild, "childKey">): void {
  live.live.delete(childKey);
}
