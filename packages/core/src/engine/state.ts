// Casing follows who reads it: a shape the engine BRANCHES on is internal camelCase; a shape it only
// COPIES keeps the wire's snake_case.
import { isJsonObject, type MutableJsonObject } from "../json.ts";
import type { JsonObject, JsonValue, NodeId } from "../grammar/types.ts";

/** The spend-cap refusal's class, minted at the launch seam (src/engine/budget.ts). */
export const BUDGET_REFUSAL_CLASS = "budget_exhausted";

const MINTED_ERROR_CLASSES = [
  "answer", "schema", "answer_schema_invalid", "timeout", "cap_exhausted", "ceiling_exceeded",
  "crashed", "transport_exhausted", "malformed_turn",
  "transport", "quota_exhausted", "not_logged_in", "provider_400", "unresolved_model",
  "unknown",
  "precondition", "inputs", "fanout_empty", "effect_receipt", // pre-spawn deaths, commit-edge gates
  BUDGET_REFUSAL_CLASS,
  "incomplete_work", "bead_close", // a promise only the harness can look into, at the commit edge
  "cancelled", "killed", "declared_failure", "seat_wait",
  "spawn", // a command that the system could not start
] as const;

/** Read-side only: a run can be closed by these, and the engine mints none of them. */
const READ_ONLY_ERROR_CLASSES = ["left_live_descendants", "quorum", "ratelimit", "resume_policy"] as const;

/** Every death class the engine can name: a closed set, so a typo in a record's class is a compile
 *  error. `unknown` is the classifier's declared open tail. */
export const ERROR_CLASSES = [...MINTED_ERROR_CLASSES, ...READ_ONLY_ERROR_CLASSES] as const;
export type ErrorClass = typeof ERROR_CLASSES[number];

/** A class read back from stored bytes: `undefined` is the field naming no class, and a word outside
 *  the vocabulary is not one. */
export function parseErrorClass(value: unknown): ErrorClass | undefined {
  const words: readonly string[] = ERROR_CLASSES;
  return typeof value === "string" && words.includes(value) ? value as ErrorClass : undefined;
}

/** The envelope every record commits, minted by `fingerprint.ts`'s `stampOf`. */
export type RecordStamp = { readonly efp: string; readonly fpRuleVersion: number };

/** `cancelled` is not a status: it is a `failed` record's error class. */
export type NodeStatus = NodeRecord["status"];
export type ReadStatus = "pending" | NodeStatus;

/** What each status answers the wave; the `satisfies` makes both directions a compile error. */
const STATUS_ANSWERS = {
  done: { served: true, settledClean: true },
  partial: { served: true, settledClean: true },
  failed: { served: false, settledClean: false },
  skipped: { served: false, settledClean: true },
} as const satisfies Record<NodeStatus, { readonly served: boolean; readonly settledClean: boolean }>;

/** Is a word read out of stored bytes a committed status? Every other word the read model reads as
 *  `pending`. */
export function isNodeStatus(word: JsonValue | undefined): word is NodeStatus {
  return typeof word === "string" && Object.hasOwn(STATUS_ANSWERS, word);
}
/** Does this status carry an answer the wave hands downstream? */
export function served(status: JsonValue | undefined): boolean {
  return isNodeStatus(status) && STATUS_ANSWERS[status].served;
}
/** The committed output a record serves downstream, and nothing for a status that answers none. */
export function servedOutput(record: NodeRecord): JsonValue | undefined {
  return served(record.status) ? record.output : undefined;
}
/** Has this status been committed: the node finished and never runs again? */
export function settled(status: ReadStatus | undefined): boolean {
  return status !== undefined && status !== "pending";
}
/** Settled without a failure: a `failed` node settles too, it just does not settle clean. */
export function settledClean(status: ReadStatus | undefined): boolean {
  return status !== undefined && status !== "pending" && STATUS_ANSWERS[status].settledClean;
}

/** The harvest stamp of a child that died with a usable answer; only `declaredStatus` is read. */
export type Harvest = { readonly declaredStatus?: string | null };
/** What a `partial` still owes: absent reads as still blocking — fail-closed. */
type Remaining = readonly JsonValue[];
/** The prose and class of a death: never a bare class, and the prose is the parity surface. */
type Death = { readonly errorClass?: ErrorClass; readonly error?: string };
/** The spawn attempts a child took, 1-based; invisible in the trace. */
type Attempts = { readonly attempts?: number };
/** The durable resumes a node outlived: recorded, not inferred. */
type Resumed = { readonly resumed?: number };
/** Tokens this life metered, read at settle from the seat's own usage: written only when non-zero. */
type Spend = { readonly spend?: number };

/** One measured row of the effect census, in the record's own shape. */
export type DeclaredEffectFact = {
  readonly file: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly ok: boolean;
};
/** The census rows ride the record on the pass and demote paths alike. */
type Receipts = { readonly effectReceipts?: readonly DeclaredEffectFact[] };

/** What an `exec` step's command did, under its record file's names; the engine copies it, reading none. */
export type Ran = {
  readonly exit_code: number; readonly duration_ms: number; readonly stdout_bytes: number; readonly stderr_bytes: number;
  readonly truncated: boolean; readonly stdout: string; readonly stderr: string; readonly stdout_tail: string; readonly stderr_tail: string;
};
type Command = { readonly ran?: Ran };

/** The committed state of one node: each hole below is a commit the engine actually writes. */
export type NodeRecord =
  | ({ readonly status: "done"; readonly output: JsonValue } & RecordStamp & Death & Attempts & Resumed & Spend & Receipts & Served & Command)
  | ({ readonly status: "partial"; readonly output: JsonValue; readonly harvest?: Harvest;
      readonly remaining?: Remaining } & RecordStamp & Death & Attempts & Resumed & Spend & Receipts & Served)
  | ({ readonly status: "failed"; readonly output?: JsonValue; readonly harvest?: Harvest }
      & RecordStamp & Death & Attempts & Resumed & Spend & Receipts & Served & Command)
  | ({ readonly status: "skipped"; readonly output?: JsonValue; readonly caughtError?: string;
      readonly caughtErrorClass?: ErrorClass } & RecordStamp & Death & Attempts & Spend);

/** Internal field → the name its file under `nodes/` and the trace use: exactly the fields whose
 *  spellings DIFFER. */
const RECORD_WIRE_KEYS = {
  errorClass: "error_class",
  caughtError: "caught_error",
  caughtErrorClass: "caught_error_class",
  effectReceipts: "effect_receipts",
  fpRuleVersion: "fp_rule_version",
  declaredStatus: "declared_status",
} as const;
type RecordWireName<F extends string> =
  F extends keyof typeof RECORD_WIRE_KEYS ? (typeof RECORD_WIRE_KEYS)[F] : F;
/** The answer is the name itself and not `string`, because the row's bytes are what the parity trace
 *  compares. */
export function wireName<F extends string>(field: F): RecordWireName<F> {
  const table: Readonly<Record<string, string>> = RECORD_WIRE_KEYS;
  return (table[field] ?? field) as RecordWireName<F>;
}
/** The definition fingerprint as a GATE record files it inside its answer: the same bytes as a
 *  record's `efp`, under another name. */
export const DEF_WIRE_KEY = "_def";

/** The receipt rows a committed output carries; an output that carried none reads as no rows. */
export function receiptsIn(value: JsonValue | undefined): readonly JsonValue[] {
  const key = wireName("effectReceipts");
  return isJsonObject(value) && Array.isArray(value[key]) ? value[key] : [];
}
/** A record's `error_class`, or nothing for a status that cannot carry one. */
export function recordClass(record: NodeRecord): ErrorClass | undefined {
  return "errorClass" in record ? record.errorClass : undefined;
}
/** The harvest stamp a record carries, on the arms that can; the field test is written here alone. */
export function recordHarvest(record: NodeRecord): Harvest | undefined {
  return "harvest" in record ? record.harvest : undefined;
}
/** Does this record still owe work? YES when it declared no tail at all. */
export function hasRemaining(record: NodeRecord): boolean {
  const steps = "remaining" in record ? record.remaining : undefined;
  return steps === undefined || steps.length > 0;
}
/** A `cancelled` death is not a failure: the read model demotes it to `pending`. */
export function readsCancelled(record: NodeRecord): boolean {
  return record.status === "failed" && recordClass(record) === "cancelled";
}
/** A capped run closes as a budget partial and never as `blocked`. */
export function budgetCapped(record: NodeRecord | undefined): boolean {
  return record !== undefined && recordClass(record) === BUDGET_REFUSAL_CLASS;
}
export function leftLiveDescendants(record: NodeRecord): boolean {
  return recordClass(record) === "left_live_descendants";
}

// The sentences are the parity contract and are frozen: they live here alone.
export type Verdict = "done" | "partial" | "failed" | "stopped";
export type ReportedVerdict = Verdict | "held" | "pending";
/** The flag an `on_fail: abort` death leaves: the closer's own text, so a resume closes a flagged run
 *  with the text it was flagged with. */
export type RunAborted = string;

/** One skip its author owes a justification for; one row per unpaid arm, in total order by pruned id. */
export type SkipOwed = {
  readonly pruned: NodeId; readonly consumers: readonly NodeId[]; readonly altNamed?: NodeId;
};

/** Every way a run can end, as one closed set. */
export type DriverCloser =
  | { readonly kind: "done" }
  | { readonly kind: "stopped" }
  | { readonly kind: "budget-exhausted" }
  | { readonly kind: "held"; readonly gates: readonly string[] }
  | { readonly kind: "aborted"; readonly text: RunAborted }
  | { readonly kind: "blocked-by-failed"; readonly ids: readonly NodeId[] }
  | { readonly kind: "dead-end"; readonly at: readonly NodeId[] }
  | { readonly kind: "skip-unvalidated"; readonly owed: readonly SkipOwed[] }
  | { readonly kind: "effect-receipt"; readonly of: readonly NodeId[] }
  | { readonly kind: "graph-stuck" }
  | { readonly kind: "crashed"; readonly detail: string };

export function abortedBy(node: NodeId): DriverCloser {
  return { kind: "aborted", text: `aborted by ${String(node)}` };
}
/** The flag read back out of the checkpoint, so nothing re-parses the wording on a resumed run. */
export function abortedFlag(flag: RunAborted): DriverCloser {
  return { kind: "aborted", text: flag };
}
/** The closer of a run whose driver reported no ending, decided from the facts it left. */
export function closerFromRead(facts: {
  readonly capped: boolean;
  readonly failed: readonly NodeId[];
  readonly settledAll: boolean;
}): DriverCloser {
  if (facts.capped) return { kind: "budget-exhausted" };
  if (facts.failed.length > 0) return { kind: "blocked-by-failed", ids: facts.failed };
  return facts.settledAll ? { kind: "done" } : { kind: "graph-stuck" };
}

/** The sentence this ending prints, byte for byte as the parity contract holds it. */
export function closerText(closer: DriverCloser): string {
  switch (closer.kind) {
    case "done": return "done";
    case "stopped": return "stopped";
    case "budget-exhausted": return BUDGET_REFUSAL_CLASS;
    case "held": return `held at ${[...closer.gates].sort().join(",")}`;
    case "aborted": return closer.text;
    case "blocked-by-failed": return `blocked by failed ${closer.ids.join(",")}`;
    case "dead-end": return `blocked by failed dead_end at ${closer.at.join(",")}`;
    case "skip-unvalidated": return `blocked by skip_unvalidated: ${skipOwedNames(closer.owed)}`;
    case "effect-receipt": return `blocked by effect receipt ${closer.of.join(",")}`;
    case "graph-stuck": return "graph stuck";
    case "crashed": return `crashed: ${closer.detail}`;
    default: {
      const _exhaustive: never = closer;
      return _exhaustive;
    }
  }
}

/** The list is capped at 8 rows so the sentence stays one line; the count of what was left out says
 *  how much. */
const NAMED_ROW_CAP = 8;

function skipOwedNames(owed: readonly SkipOwed[]): string {
  const named = owed.slice(0, NAMED_ROW_CAP).map((gap) =>
    `${String(gap.pruned)} -> ${gap.consumers.join(",")}` +
    (gap.altNamed === undefined
      ? " (no alternate_validation, no skip_ok)"
      : ` (named alternate \`${String(gap.altNamed)}\` never ran green)`));
  const left = owed.length - NAMED_ROW_CAP;
  return named.join("; ") + (left > 0 ? `; +${String(left)} more` : "");
}

/** The read model's verdict law: a block by failed nodes is a failure; every other ending keeps the
 *  planned word. */
export function closerVerdict(closer: DriverCloser, planned: ReportedVerdict): ReportedVerdict {
  if (planned === "held") return "held";
  switch (closer.kind) {
    case "stopped": return "stopped";
    case "budget-exhausted": return "partial";
    case "done": return planned === "failed" ? "failed" : "done";
    case "blocked-by-failed": case "dead-end": case "skip-unvalidated": return "failed";
    case "held": return "held";
    case "aborted": case "effect-receipt": case "graph-stuck": case "crashed": return planned;
    default: {
      const _exhaustive: never = closer;
      return _exhaustive;
    }
  }
}

/** How a child that produced no clean answer died: one variant per cause, each with its own class and
 *  prose. */
export type ChildDeath =
  | { readonly kind: "wall"; readonly declaredS: number }
  | { readonly kind: "exit"; readonly code: number; readonly capture: string }
  | { readonly kind: "turn-limit"; readonly turns: number }
  /** What the harness knows of the failed request beyond its words; absent leaves the class to the
   *  words. `limit` is a login that is at its limit and has asked nothing: `untilMs` is when that ends, if the harness knows. */
  | { readonly kind: "model-error"; readonly detail: string; readonly cause?: number | "connection" | "quota" | "login" }
  | { readonly kind: "model-error"; readonly detail: string; readonly cause: "limit"; readonly untilMs?: number }
  | { readonly kind: "interrupted"; readonly detail: string }
  | { readonly kind: "rejected"; readonly issues: readonly string[] }
  | { readonly kind: "unparseable"; readonly error: string }
  | { readonly kind: "no-answer" }
  /** Its answer says that the work did not land. */
  | { readonly kind: "declared" }
  /** A person ended it. */
  | { readonly kind: "killed" }
  /** It was not asked: other runs had every seat for as long as it would have had to work. */
  | { readonly kind: "no-seat"; readonly waitedS: number }
  | { readonly kind: "ceiling"; readonly ceiling: "max_api_calls" | "max_input_tokens";
      readonly declared: number; readonly observed: number };

/** The provenance of a death harvest; the death prose names whichever won. */
export type HarvestSource = "stdout" | "workdir";

export type ChildOutcome = {
  readonly answer?: JsonValue;
  readonly death?: ChildDeath;
  readonly capture?: string;
  readonly answerFile?: string;
  /** Absent reads as `stdout`, the label the legacy path's bytes carry. */
  readonly harvestSource?: HarvestSource;
  readonly declinedFenceIssues?: readonly string[];
  readonly retrySpent?: boolean;
} & Attempts & Resumed & Spend & Served;

/** The route the step was SERVED on: the model id and provider the seat named in the reply that
 *  answered (or killed) the life, read off the conversation's own transcript, never off the graph. */
export type Served = { readonly served_model?: string; readonly served_provider?: string };

/** The route face as a record's bytes carry it: a pair with no route in it is absent. */
export function servedOf(served: Served): Served {
  return served.served_model === undefined || served.served_provider === undefined
    ? {}
    : { served_model: served.served_model, served_provider: served.served_provider };
}

/** The attempt ledger as a record's bytes carry it: a field that would say nothing is absent. */
export function ledgerOf(paid: Attempts & Resumed & Spend): Attempts & Resumed & Spend {
  return {
    ...(paid.attempts === undefined ? {} : { attempts: paid.attempts }),
    ...(paid.resumed === undefined || paid.resumed === 0 ? {} : { resumed: paid.resumed }),
    ...(paid.spend === undefined || paid.spend === 0 ? {} : { spend: paid.spend }),
  };
}

/** A child's verdict before it is stamped: `skipped` is out, because only `plan` commits it. */
export type Settled = {
  readonly status: Exclude<NodeStatus, "skipped">;
  readonly output?: JsonValue;
  readonly errorClass?: ErrorClass;
  readonly error?: string;
  readonly harvest?: Harvest;
  readonly remaining?: Remaining;
} & Attempts & Resumed & Spend & Served & Command;

export function recordFrom(
  stamp: RecordStamp,
  disposed: Settled,
): NodeRecord {
  const death = {
    ...(disposed.errorClass === undefined ? {} : { errorClass: disposed.errorClass }),
    ...(disposed.error === undefined ? {} : { error: disposed.error }),
  };
  const ledger = ledgerOf(disposed);
  const served = servedOf(disposed);
  const command = disposed.ran === undefined ? {} : { ran: disposed.ran };
  switch (disposed.status) {
    case "partial":
      return {
        status: "partial",
        output: disposed.output ?? null,
        ...(disposed.harvest === undefined ? {} : { harvest: disposed.harvest }),
        remaining: disposed.remaining ?? [],
        ...stamp,
        ...death,
        ...ledger,
        ...served,
      };
    case "failed":
      return {
        status: "failed",
        ...stamp,
        ...death,
        ...ledger,
        ...served,
        ...command,
        ...(disposed.output === undefined ? {} : { output: disposed.output }),
      };
    case "done":
      return { status: "done", output: disposed.output ?? null, ...stamp, ...death, ...ledger, ...served, ...command };
    default: {
      const _exhaustive: never = disposed.status;
      return _exhaustive;
    }
  }
}

/** The whole record as a reader outside the engine sees it: every field under its wire name, in the record's order, and
 *  what a command did among them. */
export function recordWireDoc(record: NodeRecord): JsonObject {
  const named = (fields: NodeRecord | Harvest): JsonObject =>
    Object.fromEntries(Object.entries(fields).map(([field, value]) => [wireName(field), value as JsonValue]));
  const harvest = recordHarvest(record);
  const { ran, ...own } = named(record);
  return { ...own, ...(isJsonObject(ran) ? ran : {}), ...(harvest === undefined ? {} : { harvest: named(harvest) }) };
}

/** The census rows a record carries as the trace shows them, without the size of each file. */
function shownReceipts(record: NodeRecord): MutableJsonObject {
  const rows = "effectReceipts" in record ? record.effectReceipts : undefined;
  return rows === undefined ? {} : { [wireName("effectReceipts")]: rows.map(({ bytes: _bytes, ...row }) => row) };
}

/** The fields of a record that the trace shows; what is not here is not shown, so a field added to the
 *  record is named here. */
export function recordTraceFields(record: NodeRecord): MutableJsonObject {
  const out: MutableJsonObject = {};
  const errorClass = recordClass(record);
  if (errorClass !== undefined) out[wireName("errorClass")] = errorClass;
  if ("error" in record && record.error !== undefined) out["error"] = record.error;
  Object.assign(out, shownReceipts(record));
  if (record.output !== undefined) out["output"] = record.output;
  return out;
}

/** The exit handler's published fields: narrower than a DAG row's, and pinned by the recorded traces. */
export function exitRecordTraceFields(record: NodeRecord, status: ReadStatus): MutableJsonObject {
  const out: MutableJsonObject = {};
  if (status !== "skipped" && status !== "pending" && record.output !== undefined) out["output"] = record.output;
  Object.assign(out, shownReceipts(record));
  if (status === "failed") {
    const errorClass = recordClass(record);
    if (errorClass !== undefined) out[wireName("errorClass")] = errorClass;
  }
  return out;
}
