// The whole run as one JSON document: what a harness adapter stores, and five functions over it. `open` makes
// the document from a graph, `want` reads off it what should exist now, `next` takes what has happened and gives
// the document after it, `answer` puts a person's answer in, and `trace` is what a person is shown of it. `drive`
// (`drive.ts`) is the loop over them, for a harness that lets its adapter own one. `view` (`view.ts`) is what a UI
// shows of a run at any time, and what an adapter sends its owner. Nothing here decides anything:
// a run is woken by `engine/wakes.ts`, an agent by `engine/attempt.ts` and a gate by `engine/gate-step.ts`, and this
// file carries what one of them answers to the other.
//
// An adapter stores the document whole and makes true what `want` lists. No type can say the rest. A number is the
// law of the kit (`test/adapter-kit/kit.ts`) that goes red on an adapter that breaks the rule.
//
//  1. Store the document you were given before you act on it. (2, 4)
//  2. Let one writer at a time store it: a person's answer goes in between two drivers, or through the one there is.
//  3. Act on `want` after every store, and once when you start: what a driver that died left undone is in it. (8)
//  4. Have the run dir as `want` says before an agent or a check starts: the folder, the record files, and every work dir. `fill` of
//     `localFiles` does both. (8)
//  5. End every round that is no longer in `prompts`, before you send a new one. (1, 2, 4, 8)
//  6. Send each prompt id once and run each probe id once, in the order listed. A check that ended with its driver is
//     started again, with the time `startCheck` says it has. (2, 3, 7)
//  7. Send every prompt of one `key` into the same conversation, and report all of it with each round. (10)
//  8. Call `next` when a round or a probe has ended, and at `wakeAtMs` if neither has. (1, 2, 4, 5, 6, 7)
//  9. Read the clock, and then each round as of one moment: a round has ended, and you report all its words, or it
//     was still running after the words you report. Report the rounds in `waiting` too: what they said is all their
//     agent leaves if it goes no further. The kit cannot reach this one; `test/run-order.tear.ts` and
//     `test/whole-run.tear.ts` do.
// 10. Report an end with the instant it happened and not the one you saw it (2), and a round with the instant its prompt went out: what you
//     take to get there is no part of its agent's `timeout`.
// 11. Report a round that was lost with its harness as ended, with a death of kind `interrupted`.
// 12. Report each prompt as a `user` turn, ahead of what was said to it. Core takes the last `user` turn for the start of
//     the current attempt: without it, a round that says nothing usable is judged by the answer of the round before. (9)
// 13. Start the `file` of a probe that has one, hand it `argv` as it stands, `argv[0]` too, and look for no other program
//     when it cannot start. Its PATH is what `checkPath` makes of yours: agents write to the folder it runs in. (11)
//     A probe with a `command` is an `exec` step, which has effects: end it as soon as it is no longer in `probes`, and see
//     that the one a dead driver left is gone before you start it again. It is over when its program is, whatever that left
//     at work in the background. Refuse it when its `cwd`, links followed, is no folder in the run dir. Only a host that
//     says it serves `exec` is given one. `test/commands.tear.ts` has the order.
// 14. Where runs share fewer seats than they could use, say in `Host.seats` which agents have one, from `open` on. Give one
//     to an agent of `queued` when it is its turn, and call `next` then. An agent keeps its seat while it is in `prompts`,
//     from one round to the next, and gives it back when it no longer is. A driver that comes back begins with `resumed`.
//     `test/seats.tear.ts` holds what core makes of it.
import { resolve } from "node:path";
import type { AgentLaunch, AttemptCheckpoint, ExecLaunch, GateLaunch, ProbeResult } from "./engine/adapter.ts";
import { isJsonObject, pyList } from "./json.ts";
import { killedAttempt, stepAttempt, takenUp } from "./engine/attempt.ts";
import type { Unkept } from "./engine/declared-effects.ts";
import { settleChild } from "./engine/children.ts";
import type { Round, Turn } from "./engine/evidence.ts";
import { execSettled, PARSE_BYTES, PRINTED_BYTES } from "./engine/exec-step.ts";
import { checkDeadlineMs, gateAnswerIsMember, stepGate, type StoredGate } from "./engine/gate-step.ts";
import type { Files } from "./engine/harvest.ts";
import { recordFiles, type RunFile } from "./engine/run-dir.ts";
import { runLaunch, STORED_VERSION, UnreadableDocument, unreadableFrom, decodeWave, type ModelSeat, type RunLaunch, type RunRecords, type RunResult, type RunWave } from "./engine/run-state.ts";
import { msToS } from "./engine/time.ts";
import { printedOutputsOf, traceOfEnding } from "./engine/trace.ts";
import {
  bootRefusal, openAgent, openGate, openWave, wakeRun,
  type ChildEnd,
} from "./engine/wakes.ts";
import type { ValidateEnv } from "./grammar/env.ts";
import { DoorFault } from "./grammar/errors.ts";
import type { GraphWarning } from "./grammar/errors.ts";
import type { JsonObject, JsonValue, NodeId } from "./grammar/types.ts";
import { toGraph } from "./grammar/parse.ts";
import { nodeId } from "./grammar/wire.ts";
import { DEFAULT_RESTART_LIMIT, materialize, type LaunchArgs, type LaunchRefusal } from "./launch.ts";

/** Which start of its key a child is: the run's `revision` then, unless that was none. */
type Life = { readonly revision?: number };

type AgentChild = Life & {
  readonly kind: "agent";
  /** A person has ended it. */
  readonly killed?: true;
  readonly startedAtMs: number;
  readonly launch: AgentLaunch;
  readonly agent: AttemptCheckpoint;
  /** The attempt the last prompt was for, which names it. 0 is an agent that has had none. */
  readonly asked: number;
  /** What that prompt said when it was not the launch's own. */
  readonly note?: string;
};

type GateChild = Life & {
  readonly kind: "gate";
  readonly startedAtMs: number;
  readonly launch: GateLaunch;
  readonly gate: StoredGate;
  readonly held: boolean;
  readonly wakeAtMs?: number;
  readonly answer?: string;
  /** How many probes it has asked for, which names the one it waits on. */
  readonly probes: number;
  readonly probe?: { readonly argv: readonly string[]; readonly cwd: string; readonly timeoutS: number; readonly askedAtMs: number };
};

type ExecChild = Life & {
  readonly kind: "exec";
  /** A person has ended it. */
  readonly killed?: true;
  /** Its command has run since then: a driver that takes the run up starts it anew. */
  readonly startedAtMs: number;
  readonly launch: ExecLaunch;
};

type Child = AgentChild | GateChild | ExecChild;

/** A run. It is JSON, it holds all core knows of the run, and only this file and `view.ts` read into it. */
export type Run = {
  readonly v: typeof STORED_VERSION;
  /** Absolute. */
  readonly runDir: string;
  readonly launch: Omit<RunLaunch, "v">;
  readonly wave: RunWave;
  /** The children that should exist, by child key and in the order they were started. */
  readonly children: Readonly<Record<string, Child>>;
  readonly wakeAtMs?: number;
  readonly held: boolean;
  /** Its records are the wave's. */
  readonly ended?: Omit<RunResult, "records">;
  readonly ledger?: RunFile;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
  /** When each child ran that is over, by its key, and when each step was recorded, by its node id. */
  readonly times: Readonly<Record<string, { readonly startedAtMs?: number; readonly endedAtMs: number; readonly revision?: number }>>;
  /** How often steps of it were made to start over; a child that started since carries it in the names of its prompts and probes. */
  readonly revision?: number;
  /** The answers to gates that have not asked yet, by the gate's id. */
  readonly answers?: Readonly<Record<string, string>>;
  /** What became of every command it was given, by the command's id. */
  readonly receipts?: Readonly<Record<string, Receipt>>;
};

/** One child a command ended: its step, and the item index of a fan-out or consolidate child. */
export type EndedStep = { readonly step: NodeId; readonly item?: number };

/** What an amendment reports of the difference it judged; each field is left out when empty. */
type AmendmentReport = {
  readonly added?: readonly NodeId[];
  readonly changed?: readonly NodeId[];
  readonly removed?: readonly NodeId[];
  readonly changedFields?: readonly { readonly step: NodeId; readonly fields: readonly string[] }[];
  /** The steps that had started and keep running. */
  readonly keepRunning?: readonly NodeId[];
  /** Of an amendment the finished steps behind a result that is made anew, which start again. Of a retry those that read something
   *  of the earlier result, which do not. */
  readonly invalidated?: readonly { readonly step: NodeId; readonly status: string }[];
  /** The steps whose work the amendment sets against the new graph: added, changed, or behind one. */
  readonly affected?: readonly NodeId[];
  /** Of a stopped run that goes on: the steps that have no result. */
  readonly pending?: readonly NodeId[];
};

/** What became of a command. `revision`, when present, is the run's revision after it; older receipts do not carry it. */
export type Receipt =
  | ({ readonly refused: string; readonly why: string; readonly steps?: readonly NodeId[]; readonly options?: readonly string[]; readonly revision?: number } & AmendmentReport)
  | ({
      /** `answer`: the gate, the value taken, and whether the run goes on rather than wait at another gate. */
      readonly gate?: NodeId; readonly answer?: string; readonly goesOn?: boolean;
      /** `kill`: the step that was asked for. */
      readonly step?: NodeId;
      /** `kill`, `stop`, `amend`: what it ended, by step and item; stored receipts hold a child key (`a#0`) here. */
      readonly ended?: readonly (EndedStep | string)[];
      /** `kill`, `stop`: what follows when nothing was at work. */
      readonly says?: string;
      /** `amend`, `retry`: the steps that start over, each once the steps before it let it. */
      readonly again?: readonly NodeId[];
      readonly revision?: number;
    } & AmendmentReport);

/** What `open` and `next` read of the machine they run on. */
export type Host = {
  /** By the clock every instant you report is read from. */
  readonly nowMs: number;
  /** `Math.random`: each re-drive draws its own wait, so that siblings do not come back together. */
  readonly draw: () => number;
  readonly files: Files;
  /** The agents that have a seat now, by prompt key: one without a seat is not asked and the time it waits is no part of its
   * `timeout`; left out, every agent has one. */
  readonly seats?: readonly string[];
  /** Whether a prompt of this agent goes on in an earlier round's session rather than start a new conversation. Left out,
   *  the answer is whether its conversation holds an assistant turn. */
  readonly resumes?: (key: string) => boolean;
  /** For a host that serves `repo` or `bead_close`. */
  readonly unkept?: Unkept;
};

export type Prompt = {
  readonly id: string;
  /** The agent it is for. Its conversation holds what earlier prompts of the same key were told and said. */
  readonly key: string;
  readonly text: string;
  /** The same for every prompt of one key. */
  readonly launch: AgentLaunch;
};

export type Probe = {
  /** `gate` is the step it is for. */
  readonly id: string; readonly gate: NodeId; readonly argv: readonly string[]; readonly cwd: string;
  /** The program to start, when `argv[0]` is a bare name: the file the door judged. */
  readonly file?: string;
  /** How long it may run, for a driver that starts it when it is asked for. */
  readonly timeoutS: number;
  /** When its gate's time is up. A command's probe has none. */
  readonly deadlineMs?: number;
  /** It is the command of an `exec` step and no check: `ProbeResult.command` says what became of it. */
  readonly command?: {
    /** All it reads from its stdin. */
    readonly stdin: string;
    /** The variables its step names. It gets these, those that the harness gives every command, and no others. */
    readonly env: readonly string[];
    /** How much to keep of each stream: the first and the last half of so many bytes. */
    readonly keepBytes: number;
  };
};

/** How long a check may run that starts at `nowMs`, or what it came to when its gate's time is up already: it is not run
 *  then. A crash takes its time from the check and never from the gate. */
export function startCheck({ timeoutS, deadlineMs = Infinity }: Probe, nowMs: number): { readonly timeoutS: number } | { readonly over: ProbeResult } {
  const leftS = msToS(deadlineMs - nowMs);
  return leftS > 0 ? { timeoutS: Math.min(timeoutS, leftS) }
    : { over: { lastExit: null, stdoutTail: "", stderrTail: "the check was cut off with its driver, and its gate's time ran out before it could run again" } };
}

export type { Round, RoundEnd } from "./engine/evidence.ts";

/** A check or a command the harness gave up on, with its reason: one that keeps taking its driver down. It ends its step. */
export type ProbeLost = { readonly lost: string };

/** What the harness knows, by prompt id and by probe id. Saying a thing twice is harmless, and what is left out is
 *  taken as still running. */
export type Seen = { readonly rounds: Readonly<Record<string, Round>>; readonly probes?: Readonly<Record<string, ProbeResult | ProbeLost>> };

export type Want = {
  /** The rounds that should be running, in the order to start them. An agent that waits to be asked again has none,
   *  and its conversation is still wanted: a prompt of the same key follows. */
  readonly prompts: readonly Prompt[];
  /** The last prompt of every agent that waits to be asked again: one to report, and not to send. */
  readonly waiting: readonly Prompt[];
  /** The agents that wait for a seat, by the key of their prompts, in the order they started to, and since when. */
  readonly queued: readonly { readonly key: string; readonly sinceMs: number }[];
  /** The checks and the commands that should be running. Each is a program that is ended when its time is up. */
  readonly probes: readonly Probe[];
  /** The gates an answer can open now. */
  readonly gates: readonly GateLaunch[];
  /** Nothing moves until a person answers one of `gates`: a driver may leave. */
  readonly held: boolean;
  /** What every node that is over has left, by node id. */
  readonly records: RunRecords;
  /** The files the run dir should hold, by their path in it. */
  readonly files: readonly RunFile[];
  /** When to call `next` if nothing has ended by then. */
  readonly wakeAtMs?: number;
  /** The run is over. `trace` is what a person is shown of it, and says the same `verdict`. */
  readonly result?: RunResult;
};

export type Opening = {
  /** The facts of the machine that the door judges a graph by: `hostEnv()` reads this one's. */
  readonly env: ValidateEnv;
  /** The run's alone. */
  readonly runDir: string;
  /** The model of an agent whose node names none. */
  readonly model: ModelSeat;
  /** How many rounds lost with their harness one agent may be asked again. */
  readonly restartLimit?: number;
  readonly args?: LaunchArgs;
};

/** The document of a new run, with what the door warns of in the graph that runs, or why it refuses the graph. */
export function open(graph: unknown, { env, runDir, model, restartLimit = DEFAULT_RESTART_LIMIT, args = {} }: Opening, host: Host): { readonly run: Run; readonly warnings: readonly (string | GraphWarning)[] } | { readonly refused: LaunchRefusal } {
  const door = materialize(graph, args, env);
  if (!door.ok) return { refused: door };
  const launch = runLaunch(door, { model, caps: env.caps, restartLimit });
  return { run: openLaunch(launch, resolve(runDir), host), warnings: door.warnings };
}

/** The document of a launch, with no door in front: for a harness that learns the run dir only once its store holds the
 *  run, so its door has spoken before, and for the tests that run graphs of their own making. */
export function openLaunch({ v, ...launch }: RunLaunch, runDir: string, host: Host): Run {
  const run: Run = { v, runDir, launch, wave: openWave(), children: {}, held: false, startedAtMs: host.nowMs, times: {} };
  const refused = bootRefusal(launch.graph, host.files);
  return refused === undefined ? next(run, { rounds: {} }, host) : { ...run, ended: endOf(refused), endedAtMs: host.nowMs };
}

function endOf({ records: _records, ...end }: RunResult): Omit<RunResult, "records"> {
  return end;
}

/** What a child's prompts and probes are named after. */
export const lifeOf = (key: string, { revision }: Pick<Life, "revision">): string => revision === undefined ? key : `${key}@${String(revision)}`;
/** When a child started, and nothing for an agent that has had no seat yet. */
export const startOf = (child: Child): number | undefined => child.kind === "agent" && child.asked === 0 ? undefined : child.startedAtMs;
/** What `times` keeps of a child that is gone: nothing of one that never started. */
export function timeOf(key: string, child: Child, endedAtMs: number): NonNullable<Run["times"]> {
  const startedAtMs = startOf(child);
  return startedAtMs === undefined ? {} : { [key]: { startedAtMs, endedAtMs, ...(child.revision === undefined ? {} : { revision: child.revision }) } };
}
const promptId = (key: string, child: AgentChild): string => `${lifeOf(key, child)}/${String(child.asked)}`;
const probeId = (key: string, child: GateChild): string => `${lifeOf(key, child)}/probe${String(child.probes)}`;
const commandId = (key: string, child: ExecChild): string => `${lifeOf(key, child)}/exec`;

/** What the child of a key has said by now, as far as `seen` knows. Its rounds are one conversation, so a prompt that nobody has sent yet has
 *  that of the one before it. */
export function saidBy({ children }: Run, { rounds }: Seen, key: string): readonly Turn[] {
  const child = children[key];
  return child?.kind === "agent" ? (rounds[promptId(key, child)] ?? rounds[promptId(key, { ...child, asked: child.asked - 1 })])?.turns ?? [] : [];
}

const attemptsOf = ({ children }: Run, key: string): number => {
  const child = children[key];
  return child?.kind === "agent" ? child.agent.attempts : 0;
};

/** Core reads its own documents and no others: one with another version is some other build's. */
export function refuseOthers({ v }: { readonly v: number }): void {
  const writer = unreadableFrom(v);
  if (writer !== undefined) throw new UnreadableDocument(`weef: ${writer} wrote this document (version ${String(v)})`);
}

/** Whether a stored row entry holds only objects, and a fan plan carries the list it names. */
function isStoredRowEntry(entry: unknown): boolean {
  if (entry === undefined) return true;
  if (!isJsonObject(entry)) return false;
  return Object.values(entry).every((value) => isJsonObject(value) && ("kind" in value || Array.isArray(value["items"])));
}

/** Reads a stored document as the run it holds. A document that is no run of this build, or whose graph or checkpoint core refuses, throws `UnreadableDocument`; any other error is a fault of core and is not caught. */
export function readRun(stored: unknown): Run {
  if (!isJsonObject(stored)) throw new UnreadableDocument("the stored document is no run");
  const { launch, wave, children, times, held, startedAtMs } = stored;
  const graph = isJsonObject(launch) ? launch["graph"] : undefined;
  const records = isJsonObject(wave) ? wave["records"] : undefined;
  const live = isJsonObject(wave) ? wave["live"] : undefined;
  const rows = isJsonObject(wave) ? wave["rows"] : undefined;
  const drain = isJsonObject(wave) ? wave["drain"] : undefined;
  const cells = isJsonObject(wave) ? wave["cells"] : undefined;
  const paid = isJsonObject(wave) ? wave["paid"] : undefined;
  const abortedTail = isJsonObject(wave) ? wave["abortedTail"] : undefined;
  if (!isJsonObject(graph) || !Array.isArray(graph["nodes"])
    || !isJsonObject(wave) || !isJsonObject(records) || !Array.isArray(live) || !live.every((key) => typeof key === "string")
    || !isJsonObject(rows) || !Object.values(rows).every(isStoredRowEntry)
    || !isJsonObject(drain) || !isJsonObject(cells)
    || !(paid === undefined || isJsonObject(paid))
    || !(abortedTail === undefined || Array.isArray(abortedTail))
    || !isJsonObject(children) || !isJsonObject(times) || typeof held !== "boolean"
    || !(startedAtMs === undefined || typeof startedAtMs === "number")) {
    throw new UnreadableDocument("the stored document is no run");
  }
  const run = stored as unknown as Run;
  refuseOthers(run);
  let parsed: ReturnType<typeof toGraph>;
  try {
    parsed = toGraph(graph as JsonObject);
  } catch (cause) {
    // A graph this build cannot type is a refusal of the stored document; a fault of core stays a fault.
    if (!(cause instanceof DoorFault)) throw cause;
    throw new UnreadableDocument("the stored document is no run: its graph cannot be read");
  }
  decodeWave(run.wave, parsed);
  return run;
}

/** The document as a driver takes it up that an earlier one left, whatever time went by without one. */
export function resumed(run: Run, nowMs: number): Run {
  const children = Object.entries(run.children).map(([key, child]) => [key,
    child.kind === "agent" ? { ...child, agent: takenUp(child.agent, nowMs) } : child.kind === "exec" ? { ...child, startedAtMs: nowMs } : child]);
  return { ...run, children: Object.fromEntries(children) as Run["children"] };
}

/** The document once `seen` is known. */
export function next(run: Run, seen: Seen, host: Host): Run {
  refuseOthers(run);
  if (run.ended !== undefined) return run;
  const { runDir } = run;
  const { nowMs, files, unkept } = host;
  const children: Record<string, Child> = {};
  const ends: Record<string, ChildEnd> = {};
  const due: number[] = [];
  const wake = (key: string, child: Child, drain = run.wave.drain): ChildEnd | undefined => {
    const woken = child.kind === "agent" ? agentNext(run, Object.hasOwn(drain, nodeId(key.slice(0, key.lastIndexOf("#")))), key, child, seen, host) : child.kind === "gate" ? gateNext(key, child, seen, nowMs) : execNext(key, child, seen, host);
    if ("end" in woken) return woken.end;
    children[key] = woken.child;
    if (woken.wakeAtMs !== undefined) due.push(woken.wakeAtMs);
    return undefined;
  };
  for (const [key, child] of Object.entries(run.children)) {
    const end = wake(key, child);
    if (end !== undefined) ends[key] = end;
  }

  // One that gets its seat in this wake has been sent nothing yet, so a wake that has no more need of it takes it back.
  const unstarted = new Set(Object.entries(run.children).flatMap(([key, child]) => startOf(child) === undefined ? [key] : []));
  // Only what has a child is at work. A run that its budget ended over an open gate or a command is stored with that in `live`,
  // and once it goes on, the planner would wait for it for ever.
  const wave = { ...run.wave, live: run.wave.live.filter((key) => run.children[key] !== undefined) };
  const move = wakeRun(run.launch, wave, { ends, said: (key) => saidBy(run, seen, key), attempts: (key) => attemptsOf(run, key), unstarted }, { nowMs, files, unkept, runDir });
  // A drain window that opened in this wake stands already for what the agents of its step might be asked in it.
  if (Object.keys(move.wave.drain).some((id) => !Object.hasOwn(run.wave.drain, id))) {
    for (const [key, child] of Object.entries(run.children)) if (key in children) wake(key, child, move.wave.drain);
  }
  const life = run.revision === undefined ? {} : { revision: run.revision };
  const answers = { ...run.answers };

  for (const { key, launch } of move.start) {
    const opened: Child = launch.kind === "agent"
      ? { kind: "agent", ...life, startedAtMs: nowMs, launch: launch.input, agent: openAgent(launch.input, nowMs), asked: 0 }
      : launch.kind === "exec" ? { kind: "exec", ...life, startedAtMs: nowMs, launch: launch.input }
      : { kind: "gate", ...life, startedAtMs: nowMs, launch: launch.input, gate: openGate(), held: false, wakeAtMs: nowMs, probes: 0, ...answerTo(launch.input.id, answers) };
    if (wake(key, opened) === undefined) continue;
    // It ended as it began, and a run takes an end only of a child it has stored.
    children[key] = opened;
    due.push(nowMs);
  }
  for (const key of move.kill) delete children[key];
  due.push(...move.deadlinesMs, ...(move.again ? [nowMs] : []));
  const over = move.result !== undefined;
  const times = { ...run.times };
  for (const [key, child] of Object.entries(run.children)) {
    if (over || !(key in children)) Object.assign(times, timeOf(key, child, ends[key]?.endedAtMs ?? nowMs));
  }
  for (const id of Object.keys(move.wave.records)) if (!(id in run.wave.records)) times[id] = { endedAtMs: nowMs };
  const waits = Object.values(children);
  return {
    v: STORED_VERSION, runDir, launch: run.launch, wave: move.wave, children: over ? {} : children,
    ...(over || due.length === 0 ? {} : { wakeAtMs: Math.min(...due) }),
    held: !over && !move.again && waits.length > 0 && waits.every((child) => child.kind === "gate" && child.held),
    ...(move.result === undefined ? {} : { ended: endOf(move.result) }),
    ...(move.ledger === undefined ? {} : { ledger: move.ledger }),
    startedAtMs: run.startedAtMs, ...(over ? { endedAtMs: nowMs } : {}),
    times, ...life,
    ...(Object.keys(answers).length === 0 ? {} : { answers }), ...(run.receipts === undefined ? {} : { receipts: run.receipts }),
  };
}

/** Takes the answer that came before its question out of `answers`. */
function answerTo(gate: NodeId, answers: Record<string, string>): { readonly answer?: string } {
  const { [gate]: answer } = answers;
  if (answer === undefined) return {};
  delete answers[gate];
  return { answer };
}

type Woken<C> = { readonly end: ChildEnd } | { readonly child: C; readonly wakeAtMs?: number | undefined };

function agentNext(run: Run, draining: boolean, key: string, child: AgentChild, seen: Seen, { nowMs, draw, files, seats, resumes }: Host): Woken<AgentChild> {
  const { launch: { restartLimit } } = run;
  const told = seen.rounds[promptId(key, child)];
  const startedAtMs = startOf(child);
  if (child.killed === true) {
    const attempts = startedAtMs === undefined ? 0 : child.agent.attempts;
    return { end: { settled: killedAttempt({ ...child.agent, attempts }, saidBy(run, seen, key)), startedAtMs, endedAtMs: nowMs } };
  }
  const move = stepAttempt(child.agent, child.asked === 0 ? undefined : told ?? { state: "running", turns: [] }, {
    launch: child.launch, nowMs, files, draw: draw(), restartLimit: restartLimit ?? Number.POSITIVE_INFINITY,
    seated: seats === undefined || seats.includes(lifeOf(key, child)),
    resumes: () => resumes?.(lifeOf(key, child)) ?? (told?.turns ?? []).some((turn) => turn.role === "assistant"),
    ...(child.note === undefined ? {} : { noted: child.note }),
    draining,
  });
  if (move.kind === "settled") {
    const { settled, cutAtMs } = move;
    const endedAtMs = cutAtMs ?? (told?.state === "ended" ? told.endedAtMs : nowMs);
    return { end: { settled, startedAtMs, endedAtMs, cut: cutAtMs !== undefined } };
  }
  const { agent, prompt, wakeAtMs } = move;
  if (prompt === undefined) return { child: { ...child, agent }, wakeAtMs };
  const { note: _was, ...rest } = child;
  return { child: { ...rest, startedAtMs: startedAtMs ?? nowMs, agent, asked: agent.attempts, ...(prompt === child.launch.prompt ? {} : { note: prompt }) }, wakeAtMs };
}

function gateNext(key: string, child: GateChild, { probes: ran = {} }: Seen, nowMs: number): Woken<GateChild> {
  const { answer, probe: asked, wakeAtMs: dueMs, probes, ...rest } = child;
  const told = asked === undefined ? undefined : ran[probeId(key, child)];
  const lost = told !== undefined && "lost" in told;
  if (lost && answer === undefined) return { end: { lost: told.lost, startedAtMs: child.startedAtMs, endedAtMs: nowMs } };
  const probe = lost ? undefined : told;
  const due = answer !== undefined || probe !== undefined || (asked === undefined && dueMs !== undefined && dueMs <= nowMs);
  if (!due) return { child, wakeAtMs: dueMs };
  const move = stepGate(child.launch, child.gate, { answer, probe: probe === undefined || asked === undefined ? undefined : { left: probe, askedAtMs: asked.askedAtMs } }, nowMs);
  if (move.kind === "settled") return { end: { settled: move.settled, startedAtMs: child.startedAtMs, endedAtMs: nowMs } };
  const { wakeAtMs, held } = move;
  return {
    child: {
      ...rest, gate: move.gate, held, ...(wakeAtMs === undefined ? {} : { wakeAtMs }),
      ...(move.probe === undefined ? { probes } : { probes: probes + 1, probe: { ...move.probe, askedAtMs: nowMs } }),
    },
    wakeAtMs,
  };
}

/** Only its end moves it. */
function execNext(key: string, child: ExecChild, { probes = {} }: Seen, { nowMs, files }: Host): Woken<ExecChild> {
  const times = { startedAtMs: child.startedAtMs, endedAtMs: nowMs };
  if (child.killed === true) return { end: { settled: settleChild({ death: { kind: "killed" } }), ...times } };
  const told = probes[commandId(key, child)];
  if (told === undefined) return { child };
  return { end: "lost" in told ? { lost: told.lost, ...times } : { settled: execSettled(child.launch, told.command, files), ...times } };
}

export function want(run: Run): Want {
  refuseOthers(run);
  const { wave, children, ledger, wakeAtMs, held, ended } = run;
  const prompts: Prompt[] = [];
  const waiting: Prompt[] = [];
  const queued: { readonly key: string; readonly sinceMs: number }[] = [];
  const probes: Probe[] = [];
  const gates: GateLaunch[] = [];
  /** What a step names to be started, as its door judged it: a name after `env` is looked up by `env` itself, so it is handed over
   * as the file. */
  const judged = (step: NodeId, argv: readonly string[]): Pick<Probe, "argv" | "file"> => {
    const fileAt = (at: number): string | undefined => run.launch.programs?.find((one) => one.gate === step && one.at === at)?.path;
    const file = fileAt(0);
    return { argv: argv.map((word, at) => at === 0 ? word : fileAt(at) ?? word), ...(file === undefined ? {} : { file }) };
  };
  for (const [key, child] of Object.entries(children)) {
    if (child.kind === "agent") {
      const { launch, note, asked, agent } = child;
      if (agent.waiting === "seat") queued.push({ key: lifeOf(key, child), sinceMs: agent.sinceMs });
      if (asked === 0) continue;
      const last = { id: promptId(key, child), key: lifeOf(key, child), text: note ?? launch.prompt, launch };
      (agent.waiting === "round" ? prompts : waiting).push(last);
      continue;
    }
    if (child.kind === "exec") {
      const { id: gate, argv, cwd, timeoutS, stdin, env } = child.launch;
      probes.push({ id: commandId(key, child), gate, cwd, timeoutS, ...judged(gate, argv), command: { stdin, env, keepBytes: child.launch.parse === "json" ? PARSE_BYTES : PRINTED_BYTES } });
      continue;
    }
    if (child.answer !== undefined) continue;
    gates.push(child.launch);
    if (child.probe === undefined) continue;
    const { argv, cwd, timeoutS } = child.probe;
    const gate = child.launch.id;
    probes.push({ id: probeId(key, child), gate, cwd, timeoutS, deadlineMs: checkDeadlineMs(child.launch, child.startedAtMs), ...judged(gate, argv) });
  }
  const files = recordFiles(wave, toGraph(run.launch.graph));
  return {
    prompts, waiting, queued: queued.sort((one, other) => one.sinceMs - other.sinceMs), probes, gates, held, records: wave.records,
    files: ledger === undefined ? files : [...files, ledger],
    ...(wakeAtMs === undefined ? {} : { wakeAtMs }), ...(ended === undefined ? {} : { result: { ...ended, records: wave.records } }),
  };
}

type AnswerRefusal = {
  readonly refused: "not_found" | "not_a_gate" | "not_an_option" | "duplicate" | "step_over" | "stopped";
  readonly why: string;
  readonly options?: readonly string[];
};

const kindOf = (type: string): string => type === "exec" ? "an exec step" : `${type === "agent" || type === "echo" ? "an" : "a"} ${type}`;

function answerIn(output: JsonValue | undefined): string | undefined {
  // What a gate took by itself at its time limit is no answer of anybody.
  if (!isJsonObject(output) || output["_machine"] !== undefined) return undefined;
  const raw = output["answer_raw"];
  if (typeof raw === "string") return raw;
  const answer = output["answer"];
  return typeof answer === "string" ? answer : undefined;
}

/** The document with a person's answer in it, or why the gate does not take it. A gate that has not asked yet is given it
 *  when it would ask. */
export function answer(run: Run, gate: string, value: string): { readonly run: Run } | { readonly refused: AnswerRefusal["refused"]; readonly why: string; readonly options?: readonly string[] } {
  refuseOthers(run);
  const over = run.ended === undefined ? undefined : { refused: "not_found" as const, why: `the run is over: ${run.ended.verdict}` };
  for (const [key, child] of Object.entries(run.children)) {
    if (child.kind !== "gate" || child.launch.id !== gate) continue;
    if (child.answer !== undefined) return { refused: "duplicate", why: `gate '${gate}' was already answered: '${child.answer}'` };
    if (over !== undefined) return over;
    if (!gateAnswerIsMember(child.launch.options, value)) return notOption(gate, value, child.launch.options ?? []);
    return { run: { ...run, children: { ...run.children, [key]: { ...child, answer: value } }, held: false, wakeAtMs: 0 } };
  }
  const node = toGraph(run.launch.graph).nodes.find(({ id }) => id === gate);
  if (node === undefined) return { refused: "not_found", why: `there is no step '${gate}' in this run` };
  if (node.type !== "gate") return { refused: "not_a_gate", why: `step '${gate}' is ${kindOf(node.type)}, not a gate` };
  const record = run.wave.records[node.id];
  if (record !== undefined) {
    const prior = answerIn(record.output);
    if (prior !== undefined) return { refused: "duplicate", why: `gate '${gate}' was already answered: '${prior}'` };
    return { refused: "step_over", why: `gate '${gate}' is over: ${record.status}` };
  }
  if (run.answers?.[gate] !== undefined) return { refused: "duplicate", why: `gate '${gate}' was already answered: '${run.answers[gate]}'` };
  if (over !== undefined) {
    return run.ended?.verdict === "stopped"
      ? { refused: "stopped", why: "the run was stopped: amend or re-run to continue" }
      : over;
  }
  if (run.wave.stopped === true) return { refused: "stopped", why: "the run is being stopped: amend or re-run to continue" };
  if (!gateAnswerIsMember(node.options, value)) return notOption(gate, value, node.options ?? []);
  return { run: { ...run, v: STORED_VERSION, answers: { ...run.answers, [gate]: value } } };
}

function notOption(gate: string, value: string, options: readonly string[]): { readonly refused: "not_an_option"; readonly why: string; readonly options: readonly string[] } {
  return {
    refused: "not_an_option",
    why: `'${value.trim()}' is not one of gate '${gate}' options ${pyList(options)}; answer '<option>: <detail>' to add detail`,
    options,
  };
}

/** What every step that has one answered, as the trace prints it: what an author wrote or an agent answered whole, with what weef writes beside it left out. */
export function outputs(run: Run): ReadonlyMap<string, JsonValue> {
  refuseOthers(run);
  return new Map([...printedOutputsOf(run.launch.graph, run.wave.records)].map(([id, value]) => [String(id), value]));
}

/** The published trace of a run that is over or held, which is what a person is shown and what an adapter's command prints:
 *  how the run ended, and every node with what it left. Nothing for a run that is going on. */
export function trace(run: Run): JsonObject | undefined {
  const { result, held, records, gates } = want(run);
  if (result === undefined && !held) return undefined;
  return traceOfEnding(run.launch.graph, result === undefined ? { kind: "held", gates: gates.map(({ id }) => id), records } : { kind: "verdict", result });
}
