// Both read the stored document and nothing else, so every process that reads one document is told the same.
import { wireNodesOf } from "./engine/admit.ts";
import { closedRows, fanoutWireRow, type FanoutRow } from "./engine/fanout.ts";
import { checkDeadlineMs, gateWakesItself } from "./engine/gate-step.ts";
import { meters } from "./engine/plan.ts";
import { orderOnlyOf, releasedPartials, releaseLaw } from "./engine/release.ts";
import { decodeWave, spawnKeyOf, type RunResult } from "./engine/run-state.ts";
import { budgetCapped, closerText, recordClass, recordWireDoc, type ErrorClass, type NodeRecord, type NodeStatus } from "./engine/state.ts";
import { secondsToMs } from "./engine/time.ts";
import { closerOf, statesOf } from "./engine/trace.ts";
import { toGraph } from "./grammar/parse.ts";
import type { JsonObject, JsonValue, Node, NodeId } from "./grammar/types.ts";
import { nodeId } from "./grammar/wire.ts";
import { lifeOf, refuseOthers, startOf, type Run } from "./run.ts";

/** It is over. One that started nothing has no start. */
type Over = {
  readonly state: NodeStatus;
  readonly startedAtMs: number | undefined;
  readonly endedAtMs: number | undefined;
  readonly attempts: number | undefined;
  readonly model: string | undefined;
  readonly errorClass: ErrorClass | undefined;
  readonly error: string | undefined;
};

/** Since when an agent has waited for a seat, if it does: other runs have them all, and none of its time runs. */
type Queued = { readonly waitsForSeatSinceMs?: number };

/** `dueAtMs` is when it moves by itself: an agent or a command is out of time, a timer opens, a check or a question lapses. */
type Going =
  | { readonly state: "running"; readonly startedAtMs: number; readonly dueAtMs: number | undefined;
      /** The attempt an agent is at, from 1. */
      readonly attempt?: number;
      /** The agent waits until then to be asked again, and why. */
      readonly retryAtMs?: number; readonly retryWhy?: string } & Queued
  /** A gate that asks a person. `answer` takes the step's id. */
  | { readonly state: "asking"; readonly startedAtMs: number; readonly dueAtMs: number | undefined;
      readonly question: string | undefined; readonly options: readonly string[] | undefined; readonly defaultOption: string | undefined };

/** One item of a fan-out, or one batch of a consolidate step. `key` is that of its prompts. */
type ItemView = { readonly index: number; readonly key: string;
  /** The tokens it metered. An item of a fan-out names none: its step has the sum. */
  readonly spend?: number } & (({ readonly state: "pending" } & Queued) | Going | Over);

export type StepView = {
  readonly id: NodeId;
  readonly type: Node["type"];
  readonly after: readonly NodeId[];
  /** The key of its prompts, for a step that is one agent. */
  readonly key?: string;
  /** It runs once the others are over, whatever became of them. */
  readonly onExit?: true;
  /** For a fan-out or a consolidate step that has begun. */
  readonly items?: readonly ItemView[];
  /** All the tokens the step metered, in every life of it, as the budget counts them. Absent when it metered none. */
  readonly spend?: number;
} & (
  /** The steps it still waits for. With none it is next, when a seat is free. */
  | { readonly state: "pending"; readonly waitsFor: readonly NodeId[];
      /** What a gate that has not asked yet will take. */
      readonly answer?: string } & Queued
  | Going | Over
);

/** One thing the owner of a run should hear of. What there is to say of it is in the view. */
export type Notice = {
  /** The same in every view that holds it, and of no other notice: an adapter sends those whose id it has not kept as
   *  sent, after every store and once at start, since a driver may have died before sending. */
  readonly id: string;
} & (
  /** A gate asks a person, or a step failed with no `on_fail`; a step is not told of when one before it brought it down,
   *  or when its `wake_tier` is `silent`. */
  | { readonly kind: "question" | "failure"; readonly step: NodeId }
  /** The run is over. It is told alone. */
  | { readonly kind: "end" }
);

export type View = {
  readonly name: string | undefined;
  readonly startedAtMs: number;
  /** In the order of the graph. */
  readonly steps: readonly StepView[];
  /** All the tokens the run metered, as its budget counts them, including what an amendment took out of the graph;
   *  absent when it metered none. */
  readonly spend?: number;
  /** What the owner should hear of now. One that has been dealt with is no longer here, sent or not. */
  readonly notices: readonly Notice[];
} & (
  /** It says nothing of whether a driver is at work: only the adapter knows. */
  | { readonly state: "running" }
  /** Only an answer moves it. */
  | { readonly state: "held" }
  | { readonly state: "over"; readonly verdict: RunResult["verdict"]; readonly why: string; readonly endedAtMs: number | undefined }
);

export function view(run: Run): View {
  refuseOthers(run);
  const { graph, wave: { records, rows, plans, cells, drain, paid } } = decodeOf(run);
  const { nodes, states } = statesOf(graph, records);
  const { holdsBack } = releaseLaw(nodes, states, releasedPartials(nodes, states, records));
  const timesOf = (key: string): Pick<Over, "startedAtMs" | "endedAtMs"> => ({ startedAtMs: run.times[key]?.startedAtMs, endedAtMs: run.times[key]?.endedAtMs });
  // What the budget counts, by step: its record, earlier lives, open fan-out items and consolidate batches; a step
  // without a number metered nothing.
  const spendOf = new Map<NodeId, number>();
  for (const [id, { spend = 0 }] of meters({ records, paid, rows, cells })) {
    if (spend > 0) spendOf.set(id, (spendOf.get(id) ?? 0) + spend);
  }

  const promptKey = (key: string): string => lifeOf(key, run.children[key] ?? run.times[key] ?? {});

  const itemsOf = (node: Node): readonly ItemView[] => {
    if (node.type !== "agent") return [];
    const item = (index: number, over: Omit<Over, "startedAtMs" | "endedAtMs"> | undefined): ItemView => {
      const key = spawnKeyOf(node.id, index);
      const child = run.children[key];
      return { index, key: promptKey(key), ...(over !== undefined ? { ...over, ...timesOf(key) } : child === undefined ? { state: "pending" } : goingOf(child)) };
    };
    if (node.consolidate !== undefined) {
      const { planned = [], finals = [] } = cells.get(node.consolidate.from) ?? {};
      return planned.map(({ batch }) => {
        const final = finals.find((one) => one.batch === batch);
        return item(batch, final && {
          state: final.status, attempts: final.attempts, model: final.served_model,
          errorClass: final.error_class ?? undefined, error: undefined,
          ...(final.spend === undefined ? {} : { spend: final.spend }),
        });
      });
    }
    const ofRow = (row: FanoutRow): Omit<Over, "startedAtMs" | "endedAtMs"> => ({
      state: row.status, attempts: row.attempts, model: row.served_model, errorClass: row.error_class, error: row.error,
    });
    const record = records.get(node.id);
    if (node.fanout !== undefined && record !== undefined) return closedRows(record).map((row, index) => item(index, ofRow(row)));
    const plan = plans.get(node.id);
    if (plan === undefined || "fail" in plan) return [];
    return plan.items.map((_, index) => {
      const row = rows.get(node.id)?.get(index);
      return item(index, row && ofRow(fanoutWireRow(row)));
    });
  };

  const stepOf = (node: Node): StepView => {
    const { id, type, after = [] } = node;
    const items = itemsOf(node);
    const source = node.type === "agent" ? node.consolidate?.from : undefined;
    const many = source !== undefined || (node.type === "agent" && node.fanout !== undefined);
    const childKey = spawnKeyOf(id, 0);
    const step = {
      id, type, after, ...(type === "agent" && !many ? { key: promptKey(childKey) } : {}),
      ...(id === graph.on_exit ? { onExit: true as const } : {}), ...(items.length === 0 ? {} : { items }),
      ...(spendOf.get(id) === undefined ? {} : { spend: spendOf.get(id) as number }),
    };
    const starts = items.flatMap((item) => item.state === "pending" ? [] : item.startedAtMs ?? []);
    const startedAtMs = starts.length === 0 ? undefined : Math.min(...starts);
    const record = records.get(id);
    const state = states.get(id) ?? record?.status ?? "pending";
    if (record !== undefined && state !== "pending") {
      // Its one child ended before the wake that recorded it.
      const times = many || run.times[childKey] === undefined ? { ...timesOf(id), startedAtMs } : timesOf(childKey);
      return {
        ...step, state, ...times, attempts: record.attempts,
        model: record.status === "skipped" ? undefined : record.served_model, errorClass: recordClass(record), error: record.error,
      };
    }
    const child = many ? undefined : run.children[childKey];
    if (child !== undefined) {
      const going = goingOf(child);
      return going.state === "pending" ? { ...step, waitsFor: [], ...going } : { ...step, ...going };
    }
    if (startedAtMs !== undefined) return { ...step, state: "running", startedAtMs, dueAtMs: drain.get(id)?.deadlineMs };
    // A consolidate step starts as the items of its fan-out finish, whatever else its `after` names.
    const waitsFor = source === undefined ? holdsBack(node) : records.has(source) ? [] : [source];
    const answer = run.answers?.[id];
    return { ...step, state: "pending", waitsFor, ...(answer === undefined ? {} : { answer }) };
  };

  const noticeOf = (node: Node, step: StepView): Notice | undefined => {
    if ((("wake_tier" in node ? node.wake_tier : undefined) ?? graph.wake_tier) === "silent") return undefined;
    if (step.state === "asking") return { id: named(`question/${step.id}`, step.startedAtMs), kind: "question", step: step.id };
    if (step.state !== "failed" || budgetCapped(records.get(step.id))) return undefined;
    const onFail = "on_fail" in node ? node.on_fail : undefined;
    if (onFail !== undefined && onFail !== "abort") return undefined;
    // A terminal join fails on a failed parent, also one it only orders after: its record says so, and the parent's
    // failure is told once. Any other step that orders after a failure still answers for its own failure.
    const joinParentFailed = node.type === "join" && step.error?.startsWith("join parent failed:") === true;
    const broughtDown = joinParentFailed
      || step.after.some((id) => states.get(id) === "failed" && !orderOnlyOf(node).includes(id));
    return broughtDown ? undefined : { id: named(`failure/${step.id}`, step.endedAtMs), kind: "failure", step: step.id };
  };

  const steps = graph.nodes.map(stepOf);
  const { startedAtMs, endedAtMs, ended, held } = run;
  const metered = [...spendOf.values()].reduce((total, one) => total + one, 0);
  const seen = { name: graph.name, startedAtMs, steps, ...(metered === 0 ? {} : { spend: metered }) };
  if (ended === undefined) {
    return { ...seen, notices: graph.nodes.flatMap((node, at) => noticeOf(node, steps[at] as StepView) ?? []), state: held ? "held" : "running" };
  }
  return {
    ...seen, notices: [{ id: named("end", endedAtMs), kind: "end" }],
    state: "over", verdict: ended.verdict, why: closerText(ended.closer ?? closerOf(graph, records)), endedAtMs,
  };
}

/** The instant tells one asking of a step from the next. */
const named = (what: string, atMs: number | undefined): string => atMs === undefined ? what : `${what}@${String(atMs)}`;

function goingOf(child: Run["children"][string]): Going | ({ readonly state: "pending" } & Queued) {
  const { startedAtMs } = child;
  if (child.kind === "agent") {
    const { attempts, deadlineMs, ...rest } = child.agent;
    const queued = rest.waiting === "seat" ? { waitsForSeatSinceMs: rest.sinceMs } : {};
    if (startOf(child) === undefined) return { state: "pending", ...queued };
    return {
      state: "running", startedAtMs, attempt: attempts, ...queued,
      dueAtMs: rest.waiting === "seat" ? rest.sinceMs + secondsToMs(child.launch.wallS) : deadlineMs, 
      ...(rest.waiting === "backoff" ? { retryAtMs: rest.retryUntilMs, ...(rest.why === undefined ? {} : { retryWhy: rest.why }) } : {}),
    };
  }
  if (child.kind === "exec") return { state: "running", startedAtMs, dueAtMs: startedAtMs + secondsToMs(child.launch.timeoutS) };
  const { launch, gate, answer } = child;
  const { question, options, defaultOption, wait } = launch;
  // A gate with nothing of its own to wake it — a hold with no default — has no due instant: its deadline is kept
  // in the park, and only a person's answer moves it.
  const dueAtMs = gate.held === "waiting" && child.wakeAtMs !== undefined && gateWakesItself(launch) ? gate.armedUntilMs : undefined;
  if (wait?.kind === "check") return { state: "running", startedAtMs, dueAtMs: checkDeadlineMs(launch, startedAtMs) };
  if (wait !== undefined || answer !== undefined) return { state: "running", startedAtMs, dueAtMs };
  return { state: "asking", startedAtMs, dueAtMs, question, options, defaultOption };
}

export type Detail = {
  readonly definition: JsonObject;
  /** Under the names its file in the run dir uses. */
  readonly record?: JsonObject;
  /** The items of a fan-out that is open, each with what it has left. Its record has them after that. */
  readonly items?: readonly { readonly item: JsonValue; readonly record?: FanoutRow }[];
};

/** What `view` and `detail` read of a run. A page asks for the detail of every step, so it is made once for a document, which
 *  never changes: whoever goes on with a run gets another. */
type Decoded = {
  readonly graph: ReturnType<typeof toGraph>;
  readonly wire: ReturnType<typeof wireNodesOf>;
  readonly wave: ReturnType<typeof decodeWave>;
};
const decoded = new WeakMap<Run, Decoded>();

function decodeOf(run: Run): Decoded {
  const known = decoded.get(run);
  if (known !== undefined) return known;
  const graph = toGraph(run.launch.graph);
  const made: Decoded = {
    graph, wire: wireNodesOf(run.launch.graph), wave: decodeWave(run.wave, graph),
  };
  decoded.set(run, made);
  return made;
}

/** Nothing for an id that the graph does not have. */
export function detail(run: Run, step: string): Detail | undefined {
  refuseOthers(run);
  const { wire, wave: { records, rows, plans } } = decodeOf(run);
  const id = nodeId(step);
  const definition = wire.get(id);
  if (definition === undefined) return undefined;
  const record: NodeRecord | undefined = records.get(id);
  const plan = plans.get(id);
  return {
    definition, ...(record === undefined ? {} : { record: recordWireDoc(record) }),
    ...(plan === undefined || "fail" in plan ? {} : {
      items: plan.items.map((item, index) => {
        const row = rows.get(id)?.get(index);
        return { item, ...(row === undefined ? {} : { record: fanoutWireRow(row) }) };
      }),
    }),
  };
}
