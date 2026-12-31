// The spend cap: caps narrowest-first, the step's own `budget` then the run's; `est` is the mean of the
// step's metered attempts, else the run's, else 0.
import { isJsonObject } from "../json.ts";
import { BUDGET_KEY, SCOPE_NODE } from "../grammar/laws.ts";
import type { Graph, Node, NodeId, JsonObject } from "../grammar/types.ts";
import {
  BUDGET_REFUSAL_CLASS, recordClass, type NodeRecord, type ReadStatus, type RecordStamp,
} from "./state.ts";

const SCOPE_RUN = "run";
type BudgetScope = typeof SCOPE_NODE | typeof SCOPE_RUN;

/** A refusal: `spent` is measured under the refused scope, `est` the mean the check weighed. */
export type BudgetDenial = {
  readonly scope: BudgetScope; readonly cap: number; readonly spent: number; readonly est: number;
};

export type Metered = { readonly spend?: number; readonly attempts?: number };

/** The refusal for this step over what the run has metered so far. */
export function denial(
  graph: Graph,
  node: Node,
  meters: Iterable<readonly [NodeId, Metered]>,
): BudgetDenial | undefined {
  const caps: { readonly scope: BudgetScope; readonly cap: number }[] = [];
  if (node.type === "agent") {
    // The grammar admits only `{tokens: positive int}`.
    const stepCap: number | undefined = node.budget?.tokens;
    if (stepCap !== undefined) caps.push({ scope: SCOPE_NODE, cap: stepCap });
  }
  const runCap: number | undefined = graph.budget?.tokens;
  if (runCap !== undefined) caps.push({ scope: SCOPE_RUN, cap: runCap });
  if (caps.length === 0) return undefined;
  let nodeSpent = 0;
  let nodeAttempts = 0;
  let runSpent = 0;
  let runAttempts = 0;
  for (const [id, { spend, attempts = 0 }] of meters) {
    // A step that was refused metered nothing, so one refusal never feeds the est that refuses its neighbour.
    if (spend === undefined) continue;
    runSpent += spend;
    runAttempts += attempts;
    if (id === node.id) {
      nodeSpent += spend;
      nodeAttempts += attempts;
    }
  }
  const est = nodeAttempts > 0 ? Math.floor(nodeSpent / nodeAttempts)
    : runAttempts > 0 ? Math.floor(runSpent / runAttempts) : 0;
  for (const { scope, cap } of caps) {
    const spent = scope === SCOPE_NODE ? nodeSpent : runSpent;
    if (spent + est >= cap) return { scope, cap, spent, est };
  }
  return undefined;
}

export function refusalText(denied: BudgetDenial, step: NodeId): string {
  return `${BUDGET_REFUSAL_CLASS}: ${denied.scope}-scope RunBudget cap of ${String(denied.cap)} tokens has no `
    + `headroom for step '${String(step)}' (scope spent ${String(denied.spent)}, est ${String(denied.est)}; `
    + "spent+est >= cap refuses before the seat is touched). The run closes a graceful partial; "
    + "the run's budget ledger names what never started.";
}

/** The death a refused dispatch commits; `attempts: 1` counts the refused dispatch, not a billed call. */
export function refusalRecord(denied: BudgetDenial, stamp: RecordStamp, step: NodeId): NodeRecord {
  const output: JsonObject = {
    [BUDGET_KEY]: { scope: denied.scope, cap: denied.cap, spent: denied.spent, est: denied.est },
  };
  return {
    status: "failed",
    output,
    ...stamp,
    errorClass: BUDGET_REFUSAL_CLASS,
    error: refusalText(denied, step),
    attempts: 1,
  };
}

/** One refusal row per refused step; `never_launched` adds every still-pending step but no fan-out that had begun. */
export function closeLedger(
  records: ReadonlyMap<NodeId, NodeRecord>,
  states: ReadonlyMap<NodeId, ReadStatus>,
): JsonObject | undefined {
  const refusals: JsonObject[] = [];
  const never = new Set<NodeId>();
  for (const [step, record] of records) {
    if (recordClass(record) !== BUDGET_REFUSAL_CLASS || !isJsonObject(record.output)) continue;
    // What `refusalRecord` put there, and `fanoutRecord` beside the rows of a fan that had begun.
    const denied = record.output[BUDGET_KEY];
    if (!isJsonObject(denied)) continue;
    refusals.push({ step, ...denied });
    if (record.output["all_results"] === undefined) never.add(step);
  }
  if (refusals.length === 0) return undefined;
  for (const [id, state] of states) if (state === "pending") never.add(id);
  return {
    cause: BUDGET_REFUSAL_CLASS,
    refusals: refusals.sort((one, other) => JSON.stringify(one).localeCompare(JSON.stringify(other))),
    never_launched: [...never].sort(),
  };
}
