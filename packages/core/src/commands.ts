// A command has an id of its own; what became of it is stored in the run, so one told again after a crash does nothing.
import { wireNodesOf } from "./engine/admit.ts";
import { amended, cutShort, retried, stopped, type Amended, type Spent } from "./engine/again.ts";
import { metered } from "./engine/evidence.ts";
import { runLaunch, STORED_VERSION, liveChildOf, type RunLaunch, type RunWave } from "./engine/run-state.ts";
import { readsCancelled } from "./engine/state.ts";
import type { GraphWarning } from "./grammar/errors.ts";
import { toGraph } from "./grammar/parse.ts";
import type { NodeId } from "./grammar/types.ts";
import { nodeId } from "./grammar/wire.ts";
import { sortedPythonJson } from "./json.ts";
import { materialize, type LaunchRefusal } from "./launch.ts";
import { answer, next, refuseOthers, saidBy, startOf, timeOf, type EndedStep, type Host, type Opening, type Receipt, type Run, type Seen } from "./run.ts";

type NewLaunch = Pick<RunLaunch, "graph" | "programs" | "widths">;

/** The child keys among `keys` that had started; one queued for a seat has not run. */
function startedIn<K extends string>(run: Run, keys: readonly K[]): readonly K[] {
  return keys.filter((key) => {
    const child = run.children[key];
    return child !== undefined && startOf(child) !== undefined;
  });
}

/** The steps among `ids` that have a child which had started; a queued step has none. */
function startedSteps(run: Run, ids: readonly NodeId[]): readonly NodeId[] {
  return ids.filter((id) => Object.entries(run.children).some(([key, child]) => key.slice(0, key.lastIndexOf("#")) === id && startOf(child) !== undefined));
}

type AmendmentFacts = Pick<Amended, "added" | "changed" | "removed" | "changedFields" | "keepRunning" | "invalidated" | "affected" | "pending">;

/** What an amendment says of its difference, each optional field left out when empty. */
function factsOf({ added, changed, removed, changedFields, keepRunning, invalidated, affected, pending }: AmendmentFacts) {
  return {
    ...(added.length === 0 ? {} : { added }),
    ...(changed.length === 0 ? {} : { changed }),
    ...(removed.length === 0 ? {} : { removed }),
    ...(changedFields.length === 0 ? {} : { changedFields }),
    ...(keepRunning.length === 0 ? {} : { keepRunning }),
    ...(invalidated.length === 0 ? {} : { invalidated }),
    ...(affected.length === 0 ? {} : { affected }),
    ...(pending.length === 0 ? {} : { pending }),
  };
}

/** `revision`, when given, is the run's revision that the sender saw: a command sent for another is refused with a receipt, and changes nothing else. */
export type Command = { readonly id: string; readonly revision?: number } & (
  /** Answers a gate, also one that has not asked yet: it takes the answer once it would ask. */
  | { readonly do: "answer"; readonly gate: string; readonly value: string }
  /** Ends everything at work but the `on_exit` step, and the run once that has run. Only an amendment takes it up again. */
  | { readonly do: "stop" }
  /** Ends one agent or one command, whose step fails, or fails it before it starts. The others go on. */
  | { readonly do: "kill"; readonly step: string }
  /** Runs what failed again, in a run that is over, with a consolidate step whose lost answers made a step fail; every item of
   *  a fan-out and every batch that answered stands unless `whole` asks. */
  | { readonly do: "retry"; readonly whole?: boolean }
  /** Goes on with another graph `amendment` has judged; refused when it would rerun a finished unedited step `accept` does not name. */
  | { readonly do: "amend"; readonly launch: NewLaunch; readonly accept?: readonly string[] });

/** The refusal of a command sent for another revision than the run has now: one word for its shape and its why. */
export const staleRevision = (at: number, sent: number): { readonly refused: "stale_revision"; readonly why: string; readonly revision: number } => ({
  refused: "stale_revision", why: `the run is at revision ${String(at)}, and this command was sent for revision ${String(sent)}`, revision: at,
});

/** The run once `seen` is known and it has been told what it had not been told before. Commands are obeyed against the run in order, so one that changed the plan moves the revision before the next is reached. */
export function tell(run: Run, commands: readonly Command[], seen: Seen, host: Host): Run {
  refuseOthers(run);
  let now = next(run, seen, host);
  for (const command of commands) {
    if (now.receipts?.[command.id] !== undefined) continue;
    const { run: told, receipt } = obey(now, command, seen, host.nowMs);
    const was = now;
    now = next({ ...told, v: STORED_VERSION, receipts: { ...was.receipts, [command.id]: { ...receipt, revision: told.revision ?? 0 } } }, seen, host);
    // Whether the run goes on: one that waits at another gate does not, and one that is over with this answer does not.
    if ("gate" in receipt && receipt.gate !== undefined && receipt.answer !== undefined) {
      now = { ...now, receipts: { ...now.receipts, [command.id]: { ...receipt, revision: told.revision ?? 0, goesOn: !now.held && now.ended === undefined } } };
    }
    // One that was over and is again, with nothing done in between, has not ended a second time.
    const { endedAtMs } = was;
    if (endedAtMs !== undefined && now.ended?.verdict === was.ended?.verdict && JSON.stringify(now.wave.records) === JSON.stringify(was.wave.records)) now = { ...now, endedAtMs };
  }
  return now;
}

/** What an amendment would do to a run as it stands, for whoever is about to tell it. */
export type Amendment = {
  readonly launch: NewLaunch;
  readonly warnings: readonly (string | GraphWarning)[];
  readonly again: readonly NodeId[];
  readonly ended?: readonly EndedStep[];
  readonly discarded: readonly NodeId[];
  readonly added?: readonly NodeId[];
  readonly changed?: readonly NodeId[];
  readonly removed?: readonly NodeId[];
  readonly changedFields?: readonly { readonly step: NodeId; readonly fields: readonly string[] }[];
  readonly keepRunning?: readonly NodeId[];
  readonly invalidated?: readonly { readonly step: NodeId; readonly status: string }[];
  readonly affected?: readonly NodeId[];
  readonly pending?: readonly NodeId[];
};

/** Puts another graph for a run through the door that its first one went through. */
export function amendment(run: Run, graph: unknown, { env, args = {} }: Pick<Opening, "env" | "args">): Amendment | { readonly refused: LaunchRefusal } {
  refuseOthers(run);
  const door = materialize(graph, args, env);
  if (!door.ok) return { refused: door };
  const { model, restartLimit } = run.launch;
  // A step that only has its keys in another order is the run's own, to a driver that compares the two as text as well.
  const own = wireNodesOf(run.launch.graph);
  const nodes = [...wireNodesOf(door.graph)].map(([id, node]) => {
    const was = own.get(id);
    return was !== undefined && sortedPythonJson(was) === sortedPythonJson(node) ? was : node;
  });
  const { graph: judged, programs, widths } = runLaunch({ ...door, graph: { ...door.graph, nodes } }, { model, caps: env.caps, restartLimit: restartLimit ?? Number.POSITIVE_INFINITY });
  const { again, ended, discarded, added, changed, removed, changedFields, keepRunning, invalidated, affected, pending } = amended(run.wave, run.launch.graph, judged, () => ({ spend: 0, attempts: 0 }));
  const started = startedIn(run, ended);
  return {
    launch: { graph: judged, widths, ...(programs === undefined ? {} : { programs }) }, warnings: door.warnings, again,
    ...(started.length === 0 ? {} : { ended: endedSteps(run.launch.graph, started) }), discarded,
    ...factsOf({ added, changed, removed, changedFields, keepRunning: startedSteps(run, keepRunning), invalidated, affected, pending }),
  };
}

/** One child key as a step, and as its item index for a fan-out or consolidate step. */
function endedSteps(graph: Parameters<typeof toGraph>[0], keys: RunWave["live"]): readonly EndedStep[] {
  const plan = toGraph(graph);
  return keys.map((key) => {
    const child = liveChildOf(key, plan);
    return { step: child.node.id, ...("index" in child ? { item: child.index } : {}) };
  });
}

/** The steps that a retry of a run that is over would start again, for whoever is about to tell it. */
export const wouldRetry = (run: Run): readonly NodeId[] => retried(run.wave, toGraph(run.launch.graph), false).again;

type Told = { readonly run: Run; readonly receipt: Receipt };

function obey(run: Run, command: Command, seen: Seen, nowMs: number): Told {
  const no = (refused: string, why: string, steps?: readonly NodeId[], options?: readonly string[]): Told => ({
    run, receipt: { refused, why, ...(steps === undefined ? {} : { steps }), ...(options === undefined ? {} : { options }) },
  });
  const spent: Spent = (key) => {
    const child = run.children[key];
    return child?.kind === "agent" ? { spend: metered({}, saidBy(run, seen, key)).spend ?? 0, attempts: child.agent.attempts } : { spend: 0, attempts: 0 };
  };
  const at = run.revision ?? 0;
  if (command.revision !== undefined && command.revision !== at) return { run, receipt: staleRevision(at, command.revision) };
  const over = run.ended === undefined ? undefined : `the run is over: ${run.ended.verdict}`;
  switch (command.do) {
    case "answer": {
      const told = answer(run, command.gate, command.value);
      if ("refused" in told) return no(told.refused, told.why, undefined, told.options);
      return { run: told.run, receipt: { gate: nodeId(command.gate), answer: command.value } };
    }
    case "stop": {
      if (over !== undefined) return no("over", over);
      if (run.wave.stopped === true) return no("over", "the run is being stopped");
      const begun = startedIn(run, run.wave.live);
      const wave = stopped(run.wave, toGraph(run.launch.graph), begun, spent);
      const ended = endedSteps(run.launch.graph, begun.filter((key) => !wave.live.includes(key)));
      const says = `${wave.live.length === 0 ? "nothing was at work" : "the on_exit step goes on"}, and nothing more will start`;
      return { run: { ...withWave(run, wave, nowMs), held: false, wakeAtMs: nowMs }, receipt: ended.length === 0 ? { says } : { ended } };
    }
    case "kill": {
      if (over !== undefined) return no("over", over);
      const node = toGraph(run.launch.graph).nodes.find(({ id }) => id === command.step);
      if (node === undefined) return no("not_found", `the graph has no step '${command.step}'`);
      const { id, type } = node;
      if (type !== "agent" && type !== "exec") return no("no_agent", `'${id}' is a ${type}, and only an agent or a command can be killed`);
      const record = run.wave.records[id];
      if (record !== undefined && !readsCancelled(record)) return no("step_over", `step '${id}' is over: ${record.status}`);
      const mine = Object.keys(run.children).filter((key) => key.slice(0, key.lastIndexOf("#")) === id);
      const children = Object.fromEntries(Object.entries(run.children).map(([key, child]) => [key, mine.includes(key) ? { ...child, killed: true as const } : child]));
      const started = startedIn(run, run.wave.live.filter((key) => mine.includes(key)));
      const ended = endedSteps(run.launch.graph, started);
      return {
        run: { ...run, children, held: false, wave: cutShort(run.wave, run.launch.graph, id) },
        receipt: { step: id, ...(ended.length === 0 ? { says: Object.keys(run.wave.rows[id] ?? {}).some((key) => /^\d+$/u.test(key)) ? `nothing more of step '${id}' will start` : `step '${id}' will not start` } : { ended }) },
      };
    }
    case "retry": {
      if (over === undefined) {
        const gates = Object.values(run.children).flatMap((child) => child.kind === "gate" && child.answer === undefined && child.launch.wait === undefined ? [child.launch.id] : []);
        if (gates.length > 0) {
          const named = gates.map((id) => `'${String(id)}'`).join(", ");
          const why = gates.length === 1 ? `the run waits for an answer at gate ${named}: release ${named} to go on` : `the run waits for an answer at gates ${named}: release them to go on`;
          return no("held", why);
        }
        return no("running", "the run is not over yet");
      }
      if (run.ended?.verdict === "stopped") return no("stopped", "the run was stopped: amend it to go on");
      if (run.ended?.verdict !== "failed") return no("nothing_failed", over);
      const { wave, again, invalidated } = retried(run.wave, toGraph(run.launch.graph), command.whole === true);
      // A run can fail with no step failed (a dead end, an abort, a crash): nothing to run again, and the receipt says so.
      if (again.length === 0) return no("nothing_failed", over);
      return { run: goingOn(withWave(run, wave, nowMs), again, nowMs), receipt: { again, ...(invalidated.length === 0 ? {} : { invalidated }) } };
    }
    case "amend": {
      const { launch, accept = [] } = command;
      const { wave, again, ended, discarded, added, changed, removed, changedFields, keepRunning, invalidated, affected, pending } = amended(run.wave, run.launch.graph, launch.graph, spent);
      const facts = factsOf({ added, changed, removed, changedFields, keepRunning: startedSteps(run, keepRunning), invalidated, affected, pending });
      const lost = discarded.filter((id) => !accept.includes(id));
      if (lost.length > 0) {
        const namedLost = lost.map((id) => {
          const status = invalidated.find((row) => row.step === id)?.status;
          return status === undefined ? `'${String(id)}'` : `'${String(id)}' (${status})`;
        }).join(", ");
        return { run, receipt: { refused: "would_discard", why: `finished steps that nobody edited would run again: ${namedLost}; accept them to go on`, steps: lost, ...facts } };
      }
      const { programs: _old, ...kept } = run.launch;
      const [old, now] = [wireNodesOf(run.launch.graph), wireNodesOf(launch.graph)];
      // An answer was to the question as it stood.
      const answers = Object.fromEntries(Object.entries(run.answers ?? {}).filter(([id]) => JSON.stringify(old.get(nodeId(id))) === JSON.stringify(now.get(nodeId(id)))));
      const named = endedSteps(run.launch.graph, startedIn(run, ended));
      return {
        run: goingOn({ ...withWave(run, wave, nowMs), answers, launch: { ...kept, ...launch } }, again, nowMs),
        receipt: { again, ...facts, ...(named.length === 0 ? {} : { ended: named }) },
      };
    }
    default: {
      const _exhaustive: never = command;
      return _exhaustive;
    }
  }
}

function withWave(run: Run, wave: RunWave, nowMs: number): Run {
  const live = new Set<string>(wave.live);
  const children = Object.entries(run.children);
  const gone = children.filter(([key]) => !live.has(key)).map(([key, child]) => timeOf(key, child, nowMs));
  return {
    ...run, wave, children: Object.fromEntries(children.filter(([key]) => live.has(key))),
    times: Object.assign({}, run.times, ...gone) as Run["times"],
  };
}

/** The run at work again; the steps that start over have no times until they do. */
function goingOn({ ended: _ended, endedAtMs: _at, ledger: _ledger, ...run }: Run, again: readonly NodeId[], nowMs: number): Run {
  const stale = (key: string): boolean => again.some((id) => {
    if (key === id) return true;
    const index = key.startsWith(`${id}#`) ? key.slice(id.length + 1) : undefined;
    if (index === undefined || run.children[key] !== undefined || run.wave.rows[id]?.[index] !== undefined) return false;
    // A batch its cell kept is still the step's answer, so its times stay as a kept fan row's do.
    return !Object.values(run.wave.cells).some((cell) => cell?.partner === id && cell.finals.some(({ batch }) => String(batch) === index));
  });
  return {
    ...run, held: false, wakeAtMs: nowMs, revision: (run.revision ?? 0) + 1,
    times: Object.fromEntries(Object.entries(run.times).filter(([key]) => !stale(key))),
  };
}
