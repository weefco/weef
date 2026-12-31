// The scheduler as one pure function, in the wave order the recorded traces pin: a record it writes
// itself is final, and a step that publishes is refused here when no step before it left a proof.
import { nonEmpty } from "../grammar/parse.ts";
import { evalWhen } from "../grammar/when.ts";
import { isJsonObject } from "../json.ts";
import { denial, refusalRecord, type BudgetDenial, type Metered } from "./budget.ts";
import { cellDrained, cellTally, type Cell } from "./fan-cell.ts";
import { fanoutAgentItems, fanoutEmptyAborts, fanoutPlan, type AgentItem, type FanoutItem, type FanoutPlan, type FanoutResolution } from "./fanout.ts";
import { defStamp, stampOf, wireStamps, type WireNodes } from "./fingerprint.ts";
import { buildInputs, inputsBlock, INPUTS_CAP, type Inputs } from "./inputs.ts";
import { receipted, unreceiptedNodes, type Proof } from "./declared-effects.ts";
import { proofHolds, publisherRefusal } from "./publish.ts";
import {
  blockingDeclaredStatus,
  pruneStates,
  releaseLaw,
  releasedPartials,
  unmetPartial,
  unmetRequires,
  waitsOn,
  type Outputs,
} from "./release.ts";
import {
  abortedBy, abortedFlag, budgetCapped,
  isNodeStatus, readsCancelled, recordClass, recordHarvest, served, servedOutput, settled, settledClean, wireName,
  type NodeRecord, type RunAborted, type DriverCloser, type ReadStatus, type SkipOwed,
  type Verdict,
} from "./state.ts";
import { fansOf, idsOf, MISSING, readOut, refNodeId, resolveRef } from "./resolve.ts";
import type {
  AgentNode,
  ExecNode,
  GateNode,
  Graph,
  JoinNode,
  JsonObject,
  JsonValue,
  Node,
  NodeId,
  NonEmpty,
} from "../grammar/types.ts";

export type Action =
  | { readonly kind: "spawnAgent"; readonly node: AgentNode; readonly fanout?: FanoutPlan; readonly items: NonEmpty<AgentItem>; readonly inputs: string;
      /** A fan that has begun and may start no more of its items, and why. */
      readonly refused?: BudgetDenial }
  | { readonly kind: "spawnGate"; readonly node: GateNode }
  /** Offered at every wake until it runs: how many commands may run at a time is the caller's to keep. */
  | { readonly kind: "spawnExec"; readonly node: ExecNode }
  /** The record is final: its declared files are checked. */
  | { readonly kind: "commit"; readonly node: Node; readonly record: NodeRecord }
  | { readonly kind: "finish"; readonly verdict: Verdict; readonly closer?: DriverCloser }
  | { readonly kind: "flagAbort"; readonly closer: DriverCloser;
      /** The steps this wave had already admitted when the flag was born, in launch order. They run
       *  anyway; the flag empties the NEXT wave's ready set, not this one's. */
      readonly tail: readonly NodeId[] };

export type PlanCtx = Proof & {
  /** As the launcher froze them: fingerprints are over these bytes, not the typed model. */
  readonly wireNodes: WireNodes;
  readonly nodeRecordFile: (id: NodeId) => string;
  /** Once set the wave starts no agent outside `abortedTail` but `on_exit`, and closes `failed` naming the flagged node. */
  readonly aborted?: RunAborted;
  /** The agent lanes the aborting wave had already admitted: a wake under the flag launches exactly
   *  these, plus the fans `fanPlans` names. */
  readonly abortedTail?: ReadonlySet<NodeId>;
  /** Copied at `plan`'s entry so an in-place fold cannot move a decision already made. */
  readonly cells?: ReadonlyMap<NodeId, Cell>;
  /** Per fan, the list its rows were numbered against; its `fail` arm IS the empty answer. */
  readonly fanPlans?: ReadonlyMap<NodeId, FanoutResolution>;
  /** The rows of every fan that is open and has any. */
  readonly openRows?: ReadonlyMap<NodeId, ReadonlyMap<number, FanoutItem>>;
  /** The run's owner has stopped it: only `on_exit` still starts, and the run closes behind it. */
  readonly stopped?: true;
  /** What the earlier lives of a step metered that has started over. */
  readonly paid?: ReadonlyMap<NodeId, Metered>;
  /** The LIVE fan-outs that can still take an item this wake. An empty set, never an omission. */
  readonly replenishable: ReadonlySet<NodeId>;
};

/** What the run has metered, by the step it ran for: every record, `paid`, the open fans' items and
 *  every batch, since a consolidate record carries no spend. */
export function* meters(wave: {
  readonly records: ReadonlyMap<NodeId, NodeRecord>;
  readonly paid?: ReadonlyMap<NodeId, Metered> | undefined;
  readonly rows?: ReadonlyMap<NodeId, ReadonlyMap<number, FanoutItem>> | undefined;
  readonly cells?: ReadonlyMap<NodeId, Cell> | undefined;
}): Generator<readonly [NodeId, Metered]> {
  yield* wave.records;
  yield* wave.paid ?? [];
  for (const [fan, rows] of wave.rows ?? []) for (const row of rows.values()) if ("spend" in row) yield [fan, row];
  for (const { partner, finals } of wave.cells?.values() ?? []) for (const final of finals) yield [partner, final];
}

export function plan(
  graph: Graph,
  records: ReadonlyMap<NodeId, NodeRecord>,
  live: ReadonlySet<NodeId>,
  input: PlanCtx,
): Action[] {
  const ctx: PlanCtx = input.cells === undefined ? input : { ...input, cells: new Map(input.cells) };
  const nodes = graph.nodes.filter((node) => node.id !== graph.on_exit);
  const byId = new Map<NodeId, Node>(nodes.map((node) => [node.id, node]));
  const fans = fansOf(nodes);
  const ids = idsOf(nodes);
  const { stored, efpOf } = wireStamps(ctx.wireNodes);

  const { states, outputs, provenance } = readView(nodes, records);
  const visible = new Map<NodeId, NodeRecord>(records);
  let aborted = ctx.aborted === undefined ? undefined : abortedFlag(ctx.aborted);

  const actions: Action[] = [];
  /** The lanes a wake under the flag may still launch, read from the checkpoint when the flag
   *  predates this call and set here when this call raises it. */
  let admittedTail = ctx.abortedTail;
  // The agents that were ready when the last wave began: one that a commit of that wave makes ready is not among them.
  let wave: readonly AgentNode[] = [];
  function setAbortFlag(node: Node): void {
    if (aborted !== undefined) return;
    // A lane one depth below the death is not on it — that is the wave the flag was written for.
    const depth = waveDepth.get(node.id) ?? 0;
    const born = wave
      .filter((lane) => states.get(lane.id) === "pending" && (waveDepth.get(lane.id) ?? 0) <= depth)
      .map((lane) => lane.id);
    aborted = abortedBy(node.id);
    admittedTail = new Set(born);
    actions.push({ kind: "flagAbort", closer: aborted, tail: born });
  }

  const commit = (node: Node, proposed: NodeRecord): void => {
    const record = receipted(node, proposed, ctx);
    actions.push({ kind: "commit", node, record });
    visible.set(node.id, record);
    states.set(node.id, harvestReadsDone(record) ? "done" : record.status);
    const answer = servedOutput(record);
    if (answer !== undefined) outputs.set(node.id, answer);
    else outputs.delete(node.id);
  };
  const publisherDeath = (node: Node): NodeRecord | undefined => {
    const refusal = publisherRefusal(node, byId, (producer) => proofHolds(byId.get(producer), states.get(producer)));
    return refusal === undefined ? undefined : preconditionRecord(node, [refusal.why], PRECONDITION_UNMET);
  };

  // Once a spend cap has refused a step the run is ending: the agents that run land and a fan that
  // has begun goes on and closes, and nothing else is decided.
  let refusedFan = [...ctx.openRows?.values() ?? []].some((rows) => [...rows.values()].some((row) => row.kind === "refused"));
  const capped = (): boolean => refusedFan || nodes.some((node) => budgetCapped(visible.get(node.id)));
  const begun = (id: NodeId): boolean => live.has(id) || (ctx.openRows?.get(id)?.size ?? 0) > 0;
  const agentRuns = (): boolean => [...live].some((id) => byId.get(id)?.type === "agent");

  let releasedSet = releasedPartials(nodes, states, visible);
  let release = releaseLaw(nodes, states, releasedSet);
  const refresh = (): void => {
    releasedSet = releasedPartials(nodes, states, visible);
    release = releaseLaw(nodes, states, releasedSet);
  };

  const whenDecision = (node: Node): "run" | "skip" | "pass" => {
    const when = "when" in node ? node.when : undefined;
    if (when === undefined) return "run";
    const value = evalWhen(when, readOut(outputs, fans, ids));
    if (value.kind === "error") return "run";
    if (value.value) return "run";
    return "on_skip" in node && node.on_skip === "pass" ? "pass" : "skip";
  };

  const skipRecord = (node: Node, done: boolean): NodeRecord => {
    const when = stored(node.id)["when"] ?? null;
    const output: JsonValue = node.type === "gate"
      ? { gate: "skipped", when, ...defStamp(efpOf(node.id)) }
      : { agent: "skipped" };
    if (done) return { status: "done", output, ...stampOf(efpOf(node.id)) };
    return node.type === "gate"
      ? { status: "skipped", output, ...stampOf(efpOf(node.id)) }
      : { status: "skipped", ...stampOf(efpOf(node.id)) };
  };

  const PRECONDITION_UNMET = "precondition unmet: ";

  const preconditionRecord = (node: Node, missing: readonly string[], why: string): NodeRecord => ({
    status: "failed",
    output: { missing: [...missing] },
    ...stampOf(efpOf(node.id)),
    errorClass: "precondition",
    error: `${why}${missing[0] ?? ""}`,
  });

  // The wave each node belongs to: how many steps deep under its roots, over order and hard data
  // edges alike; the flag strands a wave, so this depth and not declaration order is its boundary.
  const waveDepth = new Map<NodeId, number>();
  {
    const parentsOf = new Map<NodeId, readonly NodeId[]>(
      graph.nodes.map((node) => [node.id, waitsOn(node)]));
    const depthOf = (id: NodeId): number => {
      const known = waveDepth.get(id);
      if (known !== undefined) return known;
      let depth = 0;
      for (const parent of parentsOf.get(id) ?? []) depth = Math.max(depth, depthOf(parent) + 1);
      waveDepth.set(id, depth);
      return depth;
    };
    for (const node of graph.nodes) depthOf(node.id);
  }

  // Under the flag the agent ready list is the admitted tail and the fans that had started; `on_exit`
  // is never on it, and a gate keeps a ready set the flag never reads.
  const readyAgents = (): readonly AgentNode[] => {
    const over = capped();
    // A fan whose list is resolved has started, and only here does it close.
    const mayRun = (id: NodeId): boolean => over ? begun(id)
      : aborted === undefined || admittedTail?.has(id) === true || ctx.fanPlans?.has(id) === true;
    return nodes.filter((node): node is AgentNode =>
      node.type === "agent" && states.get(node.id) === "pending"
      && !("consolidate" in node && node.consolidate !== undefined)
      && release.depsOk(node) && release.depsRes(node)
      && (!live.has(node.id) || ctx.replenishable.has(node.id))
      && mayRun(node.id));
  };

  const readyGates = (): readonly GateNode[] => nodes.filter((node): node is GateNode => node.type === "gate"
    && states.get(node.id) === "pending" && !live.has(node.id)
    && release.depsOk(node)
    && (node.requires === undefined || release.depsRes(node)));

  const readyCommands = (): readonly ExecNode[] => nodes.filter((node): node is ExecNode => node.type === "exec"
    && states.get(node.id) === "pending" && !live.has(node.id)
    && release.depsOk(node) && release.depsRes(node));

  type Launch = { readonly spawn: Action } | { readonly committed: true };

  const settle = (node: Node, record: NodeRecord): Launch => {
    commit(node, record);
    return { committed: true };
  };

  function launch(node: AgentNode | GateNode, publisher: boolean, render: (node: AgentNode) => Inputs): Launch {
    if (publisher) {
      const refusal = publisherDeath(node);
      if (refusal !== undefined) return settle(node, refusal);
    }
    const missing = unmetRequires(node, outputs, provenance, fans);
    if (missing.length > 0) {
      return settle(node, preconditionRecord(node, missing, PRECONDITION_UNMET));
    }
    const decided = whenDecision(node);
    if (decided === "skip") return settle(node, skipRecord(node, false));
    if (decided === "pass") return settle(node, skipRecord(node, true));
    // The spend cap speaks at the same seam as the publisher and precondition deaths: a refused
    // dispatch never renders inputs and never touches the seat, and gates are not capped.
    const denied = node.type === "agent"
      ? denial(graph, node, meters({ records: visible, paid: ctx.paid, rows: ctx.openRows, cells: ctx.cells }))
      : undefined;
    if (denied !== undefined) {
      if (!begun(node.id)) return settle(node, refusalRecord(denied, stampOf(efpOf(node.id)), node.id));
      refusedFan = true;
    }
    if (node.type === "gate") return { spawn: { kind: "spawnGate", node } };
    const inputs = render(node);
    if (inputs.error !== undefined) {
      return settle(node, { status: "failed", ...stampOf(efpOf(node.id)), errorClass: "inputs", error: inputs.error });
    }
    const items = agentItems(node);
    if ("fail" in items) {
      const failed = settle(node, items.fail);
      if (fanoutEmptyAborts(node)) setAbortFlag(node);
      return failed;
    }
    return {
      spawn: {
        kind: "spawnAgent", node,
        ...("fanout" in items ? { fanout: items.fanout } : {}),
        items: items.items, inputs: inputs.section,
        ...(denied === undefined ? {} : { refused: denied }),
      },
    };
  }

  function nodeInputs(node: AgentNode): Inputs {
    return buildInputs(node, {
      graph,
      records: visible,
      outputs,
      nodeRecordFile: ctx.nodeRecordFile,
    });
  }

  function postmortemInputs(node: AgentNode): Inputs {
    const built = nodeInputs(node);
    if (built.error !== undefined) return built;
    return { section: `${built.section}\n\n${inputsBlock("on_exit (run facts)", runFacts(), INPUTS_CAP)}` };
  }

  function boundaryPass(): boolean {
    const derived = pruneStates(nodes, states);
    if (derived.length > 0) {
      for (const node of derived) {
        const record: NodeRecord = {
          status: "skipped",
          output: { skipped: "all deps pruned" },
          ...stampOf(efpOf(node.id)),
        };
        commit(node, record);
      }
      return true;
    }
    const blocked = nodes.filter((node) => states.get(node.id) === "pending"
      && unmetPartial(node, states, releasedSet).length > 0);
    if (blocked.length > 0) {
      for (const node of blocked) {
        commit(node, preconditionRecord(node, unmetPartial(node, states, releasedSet),
          "blocked_by_partial_ancestor: "));
      }
      return true;
    }
    for (const node of nodes) {
      if (node.type !== "echo" || states.get(node.id) !== "pending") continue;
      if (!release.depsOk(node) || !release.depsRes(node)) continue;
      const refusal = publisherDeath(node);
      if (refusal !== undefined) {
        commit(node, refusal);
        return true;
      }
      const output: JsonValue = node.output ?? null;
      const record: NodeRecord = { status: "done", output, ...stampOf(efpOf(node.id)) };
      commit(node, record);
      return true;
    }
    for (const node of nodes) {
      if (node.type !== "join" || states.get(node.id) !== "pending") continue;
      // A parent that `on_fail` will catch has not failed for good: the join reads it as skipped, once it is. An aborted
      // run catches nothing.
      if (aborted === undefined && node.wait !== "any" && (node.after ?? []).some((dep) => states.get(dep) === "failed" && isCaught(byId.get(dep)))) continue;
      const decided = joinRecord(node, outputs, fans, states, efpOf(node.id), ids);
      if (decided === undefined) continue;
      commit(node, decided);
      return true;
    }
    return consolidatePass() || readyGates().some((gate) => "committed" in launch(gate, false, nodeInputs));
  }

  function consolidatePass(): boolean {
    for (const node of nodes) {
      if (node.type !== "agent" || node.consolidate === undefined || states.get(node.id) !== "pending") continue;
      const source = node.consolidate.from;
      const cell = ctx.cells?.get(source);
      // Under a cap it is settled when it has had a batch, and has not started otherwise.
      if (capped() && (cell?.planned.length ?? 0) === 0) continue;
      const sourceState = states.get(source);
      if (sourceState === "failed") {
        commit(node, preconditionRecord(node, [`fan-out ${source} failed`], "consolidate source failed: "));
        return true;
      }
      if (!served(sourceState)) continue;
      if (live.has(node.id) || cell === undefined || !cellDrained(cell)) continue;
      const record: NodeRecord = {
        status: "done", output: cellTally(cell), ...stampOf(efpOf(node.id)),
      };
      commit(node, record);
      return true;
    }
    return false;
  }

  function agentItems(node: AgentNode): { readonly items: NonEmpty<AgentItem>; readonly fanout?: FanoutPlan } | { readonly fail: NodeRecord } {
    if (node.fanout === undefined) {
      if (node.goal === undefined) throw new Error(`plan: agent '${node.id}' has no goal`);
      return { items: [{ index: 0, goal: node.goal }] };
    }
    const resolution: FanoutResolution = ctx.fanPlans?.get(node.id) ?? fanoutPlan(node, outputs, fans, ids);
    if ("fail" in resolution) {
      return {
        fail: {
          status: "failed",
          output: { items: [] },
          ...stampOf(efpOf(node.id)),
          errorClass: "fanout_empty",
          error: "fanout resolved to no items",
        },
      };
    }
    const rendered = nonEmpty(fanoutAgentItems(node, resolution));
    if (rendered === undefined) throw new Error(`plan: fan-out '${node.id}' resolved to no items`);
    return { items: rendered, fanout: resolution };
  }

  /** A gate holds what comes after it and nothing beside it, so it opens with the agents, and commands start with them. */
  function readyWave(): Action[] {
    const spawns: Action[] = [];
    const start = (node: AgentNode | GateNode): void => {
      const launched = launch(node, node.type === "agent", nodeInputs);
      if ("spawn" in launched) spawns.push(launched.spawn);
    };
    wave = readyAgents();
    // Listed before an agent of this wave is skipped by its `when`: the next pass prunes the gate behind it.
    const gates = readyGates();
    const commands = readyCommands();
    wave.forEach(start);
    // Beside a fan whose items are refused here, too, nothing new starts.
    if (capped()) return spawns.filter((spawn) => spawn.kind === "spawnAgent" && begun(spawn.node.id));
    for (const node of commands) spawns.push({ kind: "spawnExec", node });
    gates.forEach(start);
    return spawns;
  }

  /** Whether `on_fail` turns a failure of this node into a skip, which it does once nothing else can move. */
  function isCaught(node: Node | undefined): boolean {
    if (node?.type !== "agent" || node.on_fail === undefined || node.on_fail === "abort") return false;
    if (node.on_fail === "skip") return true;
    return node.on_fail !== node.id && byId.get(node.on_fail)?.type === "agent" && !ancestorClosure(node).has(node.on_fail);
  }

  function onFailCatch(): boolean {
    let caught = false;
    for (const node of nodes) {
      if (node.type !== "agent" || states.get(node.id) !== "failed") continue;
      const policy = node.on_fail;
      if (policy === undefined) continue;
      const dying = visible.get(node.id);
      const caughtError = dying?.status === "failed" ? dying.error : undefined;
      const caughtErrorClass = dying?.status === "failed" ? dying.errorClass : undefined;
      if (policy === "abort") {
        if (aborted !== undefined) continue;
        setAbortFlag(node);
        return true;
      }
      if (!isCaught(node)) continue;
      // A fan-out's rows belong to the fan-out, not to the death: the step behind still reads what its workers answered.
      const died = dying?.output;
      const rows = fans.has(node.id) && isJsonObject(died)
        ? ["all_results", "failed_items", "cancelled_items"].flatMap((key) => died[key] === undefined ? [] : [[key, died[key] as JsonValue] as const])
        : [];
      const kept: JsonObject = Object.fromEntries(rows);
      const output: JsonValue = {
        skipped: "on_fail",
        ...kept,
        [wireName("caughtError")]: caughtError ?? null,
        [wireName("caughtErrorClass")]: caughtErrorClass ?? null,
      };
      const record: NodeRecord = {
        status: "skipped",
        output,
        ...stampOf(efpOf(node.id)),
        ...(caughtError === undefined ? {} : { caughtError }),
        ...(caughtErrorClass === undefined ? {} : { caughtErrorClass }),
        ...(dying?.status !== "failed" || dying.spend === undefined ? {} : { attempts: dying.attempts ?? 0, spend: dying.spend }),
      };
      commit(node, record);
      caught = true;
    }
    return caught;
  }

  function ancestorClosure(node: Node): ReadonlySet<NodeId> {
    const seen = new Set<NodeId>();
    const stack = [...(node.after ?? [])];
    for (;;) {
      const id = stack.pop();
      if (id === undefined) break;
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = byId.get(id);
      if (parent !== undefined) stack.push(...(parent.after ?? []));
    }
    return seen;
  }

  /** Nothing when the run has no `on_exit` step, or has started it before. */
  function exitHandler(): Launch | undefined {
    const node = graph.nodes.find((each) => each.id === graph.on_exit);
    if (node?.type !== "agent" || visible.has(node.id) || live.has(node.id)) return undefined;
    return launch(node, false, postmortemInputs);
  }

  function runFacts(): JsonObject {
    const failed: NodeId[] = [];
    const classes: { [key: string]: JsonValue } = {};
    for (const node of nodes) {
      if (states.get(node.id) !== "failed") continue;
      failed.push(node.id);
      const record = visible.get(node.id);
      classes[node.id] = record === undefined ? "unknown" : recordClass(record) ?? "unknown";
    }
    const settledAll = nodes.every((node) => settledClean(states.get(node.id)));
    return {
      run_status: ctx.stopped === true ? "stopped" : failed.length > 0 || !settledAll ? "failed" : "done",
      failed_node_ids: failed,
      error_classes: classes,
    };
  }

  function verdictAction(): Action {
    if (nodes.some((node) => states.get(node.id) === "failed")) return { kind: "finish", verdict: "failed" };
    if (nodes.every((node) => settledClean(states.get(node.id)))) {
      const forks = deadEndForks(nodes, states, visible);
      if (forks.length > 0) {
        return { kind: "finish", verdict: "failed", closer: { kind: "dead-end", at: forks } };
      }
      const owed = skipOwed(nodes, states, visible);
      if (owed.length > 0) {
        return { kind: "finish", verdict: "failed", closer: { kind: "skip-unvalidated", owed } };
      }
      const unreceipted = unreceiptedNodes(nodes, states, visible);
      if (unreceipted.length > 0) {
        return { kind: "finish", verdict: "failed", closer: { kind: "effect-receipt", of: unreceipted } };
      }
      return { kind: "finish", verdict: "done" };
    }
    // Some step is pending, and nothing here releases it.
    return { kind: "finish", verdict: "failed", closer: { kind: "graph-stuck" } };
  }

  if (ctx.stopped === true) {
    const exit = exitHandler();
    if (exit !== undefined && "spawn" in exit) return [...actions, exit.spawn];
    return live.size > 0 ? actions : [...actions, { kind: "finish", verdict: "stopped", closer: { kind: "stopped" } }];
  }

  const COMMITS_PER_NODE = 2;
  const ABORT_FLAG_PASS = 1;
  const VERDICT_PASS = 1;
  const passLimit = nodes.length * COMMITS_PER_NODE + ABORT_FLAG_PASS + VERDICT_PASS;
  for (let pass = 0; pass < passLimit; pass += 1) {
    const grew = actions.length;
    if (capped() ? consolidatePass() : boundaryPass()) {
      refresh();
      continue;
    }
    const flaggedBefore = aborted !== undefined;
    const spawns = readyWave();
    // The next pass would not offer again an agent that sits deeper than the death. It offers a gate again.
    const flagBornHere = !flaggedBefore && aborted !== undefined;
    if (actions.length > grew && !(flagBornHere && spawns.some(({ kind }) => kind === "spawnAgent"))) {
      refresh();
      continue;
    }
    if (spawns.length > 0) return [...actions, ...spawns];
    if (capped()) return agentRuns() ? actions : [...actions, { kind: "finish", verdict: "partial" }];
    if (live.size > 0) return actions;
    if (aborted === undefined && onFailCatch()) {
      refresh();
      continue;
    }
    const exit = exitHandler();
    if (exit !== undefined && "spawn" in exit) return [...actions, exit.spawn];
    return [...actions, aborted === undefined ? verdictAction() : { kind: "finish", verdict: "failed", closer: aborted }];
  }
  throw new Error(
    `plan: the wave loop did not converge: ${passLimit} passes over ${nodes.length} nodes, `
    + `${actions.length} commits`,
  );
}

// The ONE node-state derivation the wave and the read model share: a `cancelled` death reads pending so
// a resume re-drives it, and a failed record with a valid harvest reads done.
export function readView(
  nodes: readonly Node[],
  records: ReadonlyMap<NodeId, NodeRecord>,
): {
  readonly states: Map<NodeId, ReadStatus>;
  readonly outputs: Map<NodeId, JsonValue>;
  readonly provenance: Map<NodeId, boolean>;
} {
  const states = new Map<NodeId, ReadStatus>();
  const outputs = new Map<NodeId, JsonValue>();
  const provenance = new Map<NodeId, boolean>();
  for (const node of nodes) {
    const record = records.get(node.id);
    if (record === undefined) {
      states.set(node.id, "pending");
      provenance.set(node.id, false);
      continue;
    }
    if (readsCancelled(record)) {
      states.set(node.id, "pending");
      continue;
    }
    const status = record.status;
    if (!isNodeStatus(status)) {
      states.set(node.id, "pending");
      continue;
    }
    const readsDone = harvestReadsDone(record);
    states.set(node.id, readsDone ? "done" : status);
    const answer = servedOutput(record);
    if (answer !== undefined) outputs.set(node.id, answer);
    else if (readsDone && isJsonObject(record.output)) outputs.set(node.id, record.output);
    provenance.set(node.id, recordHarvest(record) !== undefined);
  }
  return { states, outputs, provenance };
}

function harvestReadsDone(record: NodeRecord): boolean {
  if (record.status !== "failed") return false;
  const harvest = recordHarvest(record);
  return harvest !== undefined && !blockingDeclaredStatus(harvest) && isJsonObject(record.output);
}

function consumersOf(nodes: readonly Node[]): ReadonlyMap<NodeId, readonly NodeId[]> {
  const consumers = new Map<NodeId, NodeId[]>();
  for (const node of nodes) {
    for (const parent of node.after ?? []) {
      const direct = consumers.get(parent);
      if (direct === undefined) consumers.set(parent, [node.id]);
      else direct.push(node.id);
    }
  }
  return consumers;
}

// The skip ledger read by the finalize seam: a step the run's own false `when` pruned owes a
// justification once anything behind it went `done`, and an unpaid one is a failed close.
function skipOwed(
  nodes: readonly Node[],
  states: ReadonlyMap<NodeId, ReadStatus>,
  records: ReadonlyMap<NodeId, NodeRecord>,
): SkipOwed[] {
  const consumers = consumersOf(nodes);
  const byId = (one: NodeId, other: NodeId): number => String(one).localeCompare(String(other));
  const owed: SkipOwed[] = [];
  for (const node of [...nodes].sort((one, other) => byId(one.id, other.id))) {
    const record = records.get(node.id);
    if (!("when" in node) || node.when === undefined) continue; // only a `when` can skip a node, and only the two decidable kinds carry one
    if (states.get(node.id) !== "skipped" || record?.status !== "skipped") continue;
    // A skip the node's own predicate never fired owes nothing: a cascade behind a pruned parent, or a
    // death an `on_fail` arm caught, carries its marker in the record it committed.
    const marker = isJsonObject(record.output) ? record.output["skipped"] : undefined;
    if (marker === "all deps pruned" || marker === "on_fail") continue;
    const greens: NodeId[] = [];
    const seen = new Set<NodeId>([node.id]);
    const stack: NodeId[] = [node.id];
    for (;;) {
      const from = stack.pop();
      if (from === undefined) break;
      for (const child of consumers.get(from) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        stack.push(child);
        if (states.get(child) === "done") greens.push(child);
      }
    }
    if (greens.length === 0) continue; // the arm's whole subtree died: the prune default, no debt
    const named = node.alternate_validation;
    const paidBy = named !== undefined && states.get(named) === "done";
    if (paidBy || node.skip_ok === true) continue;
    const green = greens.sort(byId).slice(0, NAMED_CONSUMER_CAP);
    owed.push(named === undefined
      ? { pruned: node.id, consumers: green }
      : { pruned: node.id, consumers: green, altNamed: named });
  }
  return owed;
}

const NAMED_CONSUMER_CAP = 8;

// Read by the finalize seam: a router that settled served with >=2 consumers, every one
// terminal-skipped on an untaken edge, is a dead-end fork — a failed close.
function deadEndForks(
  nodes: readonly Node[],
  states: ReadonlyMap<NodeId, ReadStatus>,
  records: ReadonlyMap<NodeId, NodeRecord>,
): NodeId[] {
  const consumers = consumersOf(nodes);
  const edgeIsUntaken = (consumer: NodeId): boolean => {
    if (states.get(consumer) !== "skipped") return false;
    const output = records.get(consumer)?.output;
    return !(isJsonObject(output) && output["skipped"] === "on_fail");
  };
  const forks: NodeId[] = [];
  for (const node of nodes) {
    if (!served(states.get(node.id))) continue;
    const direct = consumers.get(node.id) ?? [];
    if (direct.length < 2 || !direct.every(edgeIsUntaken)) continue;
    forks.push(node.id);
  }
  return forks;
}

  // A join waits per its `wait` law: `terminal` waits for every parent and fails the join if any
  // died that no `on_fail` caught; `any` fires at the first served parent and drops legs that are
  // not done/partial. A key whose parent settled but whose path is absent fails the node.
function joinRecord(
  join: JoinNode,
  outputs: Outputs,
  fans: ReadonlySet<NodeId>,
  states: ReadonlyMap<NodeId, ReadStatus>,
  efpValue: string,
  ids: ReadonlySet<string>,
): NodeRecord | undefined {
  const after = join.after ?? [];
  const stateOf = (id: NodeId): ReadStatus => states.get(id) ?? "pending";
  const wait = join.wait ?? "terminal";
  const failJoin = (why: string): NodeRecord => ({ status: "failed", ...stampOf(efpValue), errorClass: "precondition", error: why });
  if (wait === "terminal") {
    if (!after.every((dep) => settled(stateOf(dep)))) return undefined;
    const died = after.filter((dep) => stateOf(dep) === "failed");
    if (died.length > 0) return failJoin(`join parent failed: ${died.join(",")}`);
  } else if (!after.some((dep) => served(stateOf(dep)))) {
    return undefined;
  }
  const out: Record<string, JsonValue> = {};
  for (const label of Object.keys(join.keys).sort()) {
    const ref = join.keys[label] as string;
    const value = resolveRef(outputs, ref, fans, ids);
    if (value === MISSING) {
      const head = refNodeId(ref, ids);
      if (served(stateOf(head))) {
        return failJoin(`join key ${label}<-${ref}: no such path in committed output`);
      }
      continue;
    }
    out[label] = value;
  }
  return { status: "done", output: out, ...stampOf(efpValue) };
}
