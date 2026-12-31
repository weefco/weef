import { documentOrderJson, isJsonObject, pyStr } from "../json.ts";
import { BUDGET_KEY, fanoutMajority, fanoutRaceBar } from "../grammar/laws.ts";
import { refusalText, type BudgetDenial } from "./budget.ts";
import { MISSING, resolveRef } from "./resolve.ts";
import type { AgentNode, JsonValue, NodeId } from "../grammar/types.ts";
import type { Outputs } from "./release.ts";
import { BUDGET_REFUSAL_CLASS, served, servedOf, wireName, type ErrorClass, type NodeRecord, type RecordStamp, type Served, type Settled } from "./state.ts";

export type FanoutPlan = {
  readonly total: number;
  /** How many items must end `done` before the wave starts nothing more; `undefined` waits for every item. */
  readonly stopStartingAt: number | undefined;
  readonly items: readonly JsonValue[];
};

export type FanoutResolution = FanoutPlan | { readonly fail: "fanout_empty" };

// `skip` flags the run like `abort` does: a skip reads as an abort too.
export function fanoutEmptyAborts(node: AgentNode): boolean {
  const of = node.on_fail;
  return of === undefined || of === "skip" || of === "abort";
}

export function fanoutPlan(node: AgentNode, outputs: Outputs, fans: ReadonlySet<NodeId>, ids: ReadonlySet<string>): FanoutResolution {
  const fo = node.fanout;
  if (fo === undefined) return { fail: "fanout_empty" };
  const items: JsonValue | typeof MISSING = fo.items ?? resolveRef(outputs, fo.items_from ?? "", fans, ids);
  if (items === MISSING || !Array.isArray(items) || items.length === 0) return { fail: "fanout_empty" };
  return { total: items.length, stopStartingAt: fanoutRaceBar(fo, items.length), items };
}

/** Token names the engine answers itself (`{item}`, `{index}`); a dotted spelling of either stays standing too. */
const ENGINE_TOKENS = new Set(["item", "index"]);

// Only an item's own fields interpolate, bare `{FIELD}` or dotted `{item.FIELD}`; anything else ships verbatim.
// A dotted null renders "" where bare renders `None`, and substituted text is never re-scanned.
function fmtGoal(text: string, item: JsonValue, index: number): string {
  if (text === "") return "";
  const fields = new Map<string, JsonValue>(
    item !== null && typeof item === "object"
      ? Object.entries(item as Readonly<Record<string, JsonValue>>)
      : [],
  );
  if (!fields.has("item")) {
    fields.set("item", typeof item === "string" ? item : documentOrderJson(item));
  }
  fields.set("index", index);
  return text.replace(/\{([^{}]+)\}/g, (whole: string, name: string) => {
    if (fields.has(name)) return pyStr(fields.get(name) as JsonValue);
    const field = name.startsWith("item.") ? name.slice("item.".length) : undefined;
    if (field !== undefined && /^[A-Za-z0-9_]+$/u.test(field) && !ENGINE_TOKENS.has(field)
      && fields.has(field)) {
      const value = fields.get(field) as JsonValue;
      return value === null ? "" : pyStr(value);
    }
    return whole;
  });
}

function templateItemFields(text: string): string[] {
  const seen: string[] = [];
  for (const found of text.matchAll(/\{(?:item\.)?([A-Za-z0-9_]+)\}/gu)) {
    const field = found[1] ?? "";
    if (ENGINE_TOKENS.has(field)) continue;
    if (!seen.includes(field)) seen.push(field);
  }
  return seen;
}

function itemFieldText(item: Readonly<Record<string, JsonValue>>, field: string): string {
  const value = item[field];
  return value === undefined || value === null ? "" : pyStr(value);
}

// An own goal carrying another item's value for a guarded field is re-rendered from the template; warn, never fail closed.
function itemGoal(node: AgentNode, item: JsonValue, index: number,
  items: readonly JsonValue[]): { readonly goal: string; readonly drift: string | undefined } {
  const isDict = item !== null && typeof item === "object" && !Array.isArray(item);
  const declared = isDict ? (item as Readonly<Record<string, JsonValue>>)["goal"] : undefined;
  const own = typeof declared === "string" && declared.trim() !== "" ? declared : undefined;
  const template = node.fanout?.goal;
  const base = own ?? template ?? node.goal;
  if (base === undefined && node.fanout?.items !== undefined) {
    throw new Error(`fanout: agent '${node.id}' item ${String(index)} has no goal to render`);
  }
  let goal = fmtGoal(base ?? "", item, index);
  let drift: string | undefined;
  const guarded = own === undefined ? [] : templateItemFields(template ?? "");
  if (guarded.length > 0 && own !== undefined && isDict) {
    const fields = item as Readonly<Record<string, JsonValue>>;
    const tgoal = fmtGoal(template ?? "", item, index);
    for (const field of guarded) {
      const mine = itemFieldText(fields, field);
      if (mine === "" || own.includes(mine)) continue;
      const others = new Set<string>();
      items.forEach((other, at) => {
        if (at === index || other === null || typeof other !== "object" || Array.isArray(other)) return;
        const record = other as Readonly<Record<string, JsonValue>>;
        if (record[field] !== undefined && record[field] !== null) others.add(itemFieldText(record, field));
      });
      others.delete(mine);
      for (const value of others) {
        if (value !== "" && own.includes(value)) { drift = field; break; }
      }
      if (drift !== undefined) break;
    }
    if (drift !== undefined) goal = tgoal;
  }
  if (own !== undefined && node.goal !== undefined && node.goal !== "") goal = `${node.goal}\n\n${goal}`;
  return { goal, drift };
}

// A harvested `partial` does NOT serve a quorum.
export function servedRows(rows: ReadonlyMap<number, FanoutItem>): number {
  return [...rows.values()].filter((row) => itemStatus(row) === "done").length;
}

/** How long a racing wave waits at its bar before SIGKILLing a lane still running, or `undefined` when nothing may be killed.
 *  An authored `quorum` defaults to 0; the default race has no deadline. */
export function drainSeconds(node: AgentNode): number | undefined {
  const fo = node.fanout;
  if (fo === undefined) return undefined;
  const authored = Number(fo.quorum_drain_s);
  const windowS = Number.isFinite(authored) && authored >= 0 ? authored : undefined;
  return fo.quorum !== undefined ? (windowS ?? 0) : windowS;
}

export type CancelSnapshot = {
  readonly logBytes: number;
  readonly said: boolean;
  readonly workFiles: number;
  /** What it had used by then, and in how many attempts. */
  readonly spend?: number | undefined;
  readonly attempts?: number | undefined;
  readonly harvest?: { readonly output: JsonValue; readonly remaining: readonly JsonValue[] };
};

/** The snapshot's first half: what the killed child's transcript holds, before the work dir is read. */
export type CancelConversation = Pick<CancelSnapshot, "logBytes" | "said" | "harvest">;

type CancelEvidence = {
  readonly log_bytes: number;
  readonly work_files: number;
  readonly agent_visible_output: boolean | null;
};

function cancelEvidence(snapshot: CancelSnapshot): {
  readonly evidence: CancelEvidence;
  readonly suffix: string;
} {
  const bytes = snapshot.logBytes;
  const files = snapshot.workFiles;
  const visible: boolean | null = snapshot.said || snapshot.harvest !== undefined || bytes > 0;
  const evidence: CancelEvidence = { log_bytes: bytes, work_files: files, agent_visible_output: visible };
  if (bytes === 0 && files === 0) {
    return { evidence, suffix: " — no output on disk at quorum moment" };
  }
  const state = visible === true ? "had output" : "no confirmed agent-visible output";
  return { evidence, suffix: ` — ${state} at quorum moment (log ${String(bytes)} bytes, workdir ${String(files)} files)` };
}

export type FanoutItem =
  | {
      readonly kind: "child";
      readonly item: JsonValue;
      readonly status: Settled["status"];
      readonly errorClass?: ErrorClass;
      readonly error?: string;
      readonly output?: JsonValue;
      readonly attempts?: number;
      /** Milliseconds from the item's start to its end; null when the harness did not say. */
      readonly ms?: number | null;
      readonly remaining?: readonly JsonValue[];
      /** The route this item was served on, copied from its child's settled verdict. */
      readonly served_model?: string;
      readonly served_provider?: string;
      /** The tokens it metered, absent when none were; the fan's record carries the sum. */
      readonly spend?: number;
    }
  | { readonly kind: "cancelled"; readonly item: JsonValue; readonly error: string }
  /** A spend cap refused it before it started. */
  | { readonly kind: "refused"; readonly item: JsonValue; readonly error: string; readonly denied: BudgetDenial }
  | {
      readonly kind: "drain-cancelled";
      readonly item: JsonValue;
      readonly error: string;
      readonly cancelEvidence: CancelEvidence;
      readonly output?: JsonValue;
      readonly remaining?: readonly JsonValue[];
      readonly attempts?: number;
      /** As for an item that ended by itself: the run paid for it. */
      readonly spend?: number;
    }

// Every runner-written kind has one fixed status and errorClass.
const ROW_OUTCOME: Record<Exclude<FanoutItem["kind"], "child">,
  { readonly status: Settled["status"]; readonly errorClass: ErrorClass }> = {
  "cancelled": { status: "failed", errorClass: "cancelled" },
  "drain-cancelled": { status: "failed", errorClass: "cancelled" },
  "refused": { status: "failed", errorClass: BUDGET_REFUSAL_CLASS },
};

export function itemStatus(row: FanoutItem): Settled["status"] {
  return row.kind === "child" ? row.status : ROW_OUTCOME[row.kind].status;
}

export function itemClass(row: FanoutItem): ErrorClass | undefined {
  return row.kind === "child" ? row.errorClass : ROW_OUTCOME[row.kind].errorClass;
}

export function itemOutput(row: FanoutItem): JsonValue | undefined {
  return row.kind === "child" || row.kind === "drain-cancelled" ? row.output : undefined;
}

export function itemMs(row: FanoutItem): number | null {
  return row.kind === "child" ? row.ms ?? null : null;
}

export type FanoutRow = {
  readonly item: JsonValue;
  readonly status: Settled["status"];
  readonly error_class?: ErrorClass;
  readonly error?: string;
  readonly output?: JsonValue;
  readonly cancel_evidence?: CancelEvidence;
  readonly remaining?: JsonValue[];
  readonly attempts?: number;
} & Served;

// The two row writers have different key orders, pinned by recorded prompts: spelled here, not left to a spread.
export function fanoutWireRow(row: FanoutItem): FanoutRow {
  switch (row.kind) {
    case "child":
      return {
        item: row.item,
        status: row.status,
        ...(row.errorClass === undefined ? {} : { [wireName("errorClass")]: row.errorClass }),
        ...(row.error === undefined ? {} : { error: row.error }),
        ...(row.output === undefined ? {} : { output: row.output }),
        ...(row.attempts === undefined ? {} : { attempts: row.attempts }),
        ...(row.remaining === undefined ? {} : { remaining: [...row.remaining] }),
        ...servedOf(row),
      };
    case "cancelled":
    case "refused":
      return { item: row.item, status: "failed", error: row.error, [wireName("errorClass")]: ROW_OUTCOME[row.kind].errorClass };
    case "drain-cancelled":
      return {
        item: row.item,
        status: "failed",
        error: row.error,
        [wireName("errorClass")]: "cancelled",
        cancel_evidence: row.cancelEvidence,
        ...(row.output === undefined ? {} : { output: row.output }),
        ...(row.remaining === undefined ? {} : { remaining: [...row.remaining] }),
      };
    default: {
      const _exhaustive: never = row;
      return _exhaustive;
    }
  }
}

/** The rows of a fan-out that is over, as its record holds them. */
export function closedRows(record: NodeRecord): readonly FanoutRow[] {
  const rows = isJsonObject(record.output) ? record.output["all_results"] : undefined;
  return Array.isArray(rows) ? rows as unknown as readonly FanoutRow[] : [];
}

export function childItemRow(items: readonly JsonValue[], index: number, disposed: Settled,
  ms: number | null): FanoutItem {
  return {
    kind: "child",
    item: items[index] ?? null,
    status: disposed.status,
    ...(disposed.errorClass === undefined ? {} : { errorClass: disposed.errorClass }),
    ...(disposed.error === undefined ? {} : { error: disposed.error }),
    ...(disposed.output === undefined ? {} : { output: disposed.output }),
    ...(disposed.attempts === undefined ? {} : { attempts: disposed.attempts }),
    ms,
    ...servedOf(disposed),
    ...(disposed.spend === undefined ? {} : { spend: disposed.spend }),
    ...(disposed.status === "partial" ? { remaining: disposed.remaining ?? [] } : {}),
  };
}

export function cancelledItemRow(item: JsonValue): FanoutItem {
  return { kind: "cancelled", item, error: "stopped before launch" };
}

export function refusedItemRow(item: JsonValue, denied: BudgetDenial, fan: NodeId): FanoutItem {
  return { kind: "refused", item, error: refusalText(denied, fan), denied };
}

export function drainCancelledItemRow(item: JsonValue, snapshot: CancelSnapshot): FanoutItem {
  const { evidence, suffix } = cancelEvidence(snapshot);
  return {
    kind: "drain-cancelled",
    item,
    error: `cancelled: quorum already met${suffix}`,
    cancelEvidence: evidence,
    ...(snapshot.spend === undefined ? {} : { spend: snapshot.spend, attempts: snapshot.attempts ?? 0 }),
    ...(snapshot.harvest === undefined
      ? {}
      : { output: snapshot.harvest.output, remaining: snapshot.harvest.remaining }),
  };
}

// Cancelled rows are out of the failure math and quorum denominator; the record holds no answer list, so `merged`
// is counted here and never written. A refused wave is `partial` with an answer, else `failed` of the cap's class.
export function fanoutRecord(
  plan: FanoutPlan,
  stamp: RecordStamp,
  rows: ReadonlyMap<number, FanoutItem>,
): NodeRecord {
  let spend = 0;
  let attempts = 0;
  for (const row of rows.values()) {
    // The cap weighs the mean of a metered attempt, so one that metered nothing is not among them.
    if (!("spend" in row) || row.spend === undefined) continue;
    spend += row.spend;
    attempts += row.attempts ?? 0;
  }
  return { ...fanoutOutcome(plan, stamp, rows), ...(spend === 0 ? {} : { attempts, spend }) };
}

function fanoutOutcome(plan: FanoutPlan, stamp: RecordStamp, rows: ReadonlyMap<number, FanoutItem>): NodeRecord {
  const ordered: FanoutItem[] = [];
  for (let index = 0; index < plan.total; index += 1) {
    ordered.push(rows.get(index) ?? cancelledItemRow(plan.items[index] ?? null));
  }
  const allResults = ordered.map(fanoutWireRow);
  const cancelled = ordered.filter((row) => itemClass(row) === "cancelled");
  const failed = ordered.filter((row) => !served(itemStatus(row)) && itemClass(row) !== "cancelled");
  const merged: JsonValue[] = ordered
    .filter((row) => served(itemStatus(row)))
    .map((row) => itemOutput(row) ?? null);
  const refused = ordered.flatMap((row) => row.kind === "refused" ? [row.denied] : []);
  if (refused[0] !== undefined) {
    const output = { [BUDGET_KEY]: refused[0], all_results: allResults };
    return merged.length > 0
      ? { status: "partial", output, ...stamp, errorClass: BUDGET_REFUSAL_CLASS,
        error: `${BUDGET_REFUSAL_CLASS}: ${String(refused.length)}/${String(plan.total)} items refused at the RunBudget cap; harvested ${String(merged.length)}` }
      : { status: "failed", output, ...stamp, errorClass: BUDGET_REFUSAL_CLASS,
        error: `${BUDGET_REFUSAL_CLASS}: all ${String(refused.length)} items refused pre-dispatch at the RunBudget cap (zero harvest)` };
  }
  // The credit the aggregate needs before committing `done`: the race bar or the majority, never past what the wave could field.
  const quorumReq = Math.min(plan.stopStartingAt ?? fanoutMajority(plan.total), plan.total - cancelled.length);

  if (cancelled.length === ordered.length) {
    return {
      status: "failed",
      output: { all_results: allResults },
      ...stamp,
      errorClass: "cancelled",
      error: "all items cancelled by stop",
    };
  }
  if (merged.length < quorumReq) {
    const detail = ordered
      .map((row, index) => ({ index, row }))
      .filter(({ row }) => itemStatus(row) !== "done" && itemClass(row) !== "cancelled")
      .map(({ index, row }) => `[${String(index)}] ${(row.error ?? "").slice(0, 300)}`);
    return {
      status: "failed",
      output: { all_results: allResults },
      ...stamp,
      error: `${String(failed.length)}/${String(plan.total)} items failed: ${detail
        .join("; ")
        .slice(0, 900)}`,
    };
  }
  return {
    status: "done",
    output: {
      failed_items: failed.length,
      cancelled_items: cancelled.length === 0 ? null : cancelled.length,
      all_results: allResults,
    },
    ...stamp,
  };
}

export type AgentItem = {
  readonly index: number;
  readonly goal: string;
  readonly drift?: string | undefined;
};

export function fanoutAgentItems(node: AgentNode, plan: FanoutPlan): readonly AgentItem[] {
  return plan.items.map((item, index) => ({ index, ...itemGoal(node, item, index, plan.items) }));
}