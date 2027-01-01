// Where a run stands, for whoever asks: the view of its steps is core's, whether anybody moves it is known here.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { view, outputs, trace, type Run, type StepView, type View } from "@weefco/weef-core";
import { inRun, nodeFile, runDirOf, runIds, runsRoot } from "./places.ts";
import { isObject } from "./json.ts";
import { leftNotes } from "./left.ts";
import { because, Refused } from "./refused.ts";
import { isDriven, openStore, type About, type Store } from "./store.ts";

/** `interrupted` is a run that something should move, or settle, while no process drives it: `wait`, or a command that is not
 *  refused before it is queued, starts a driver; it is `over` when nothing of it is at work any more. */
export type State = View["state"] | "interrupted";
export type Status = { readonly run: string; readonly about: About; readonly state: State; readonly driven: boolean; readonly view: View; readonly revision: number };

export const dirOf = (id: string): Effect.Effect<string, Refused> => Effect.suspend(() => {
  const dir = runDirOf(id);
  return dir === undefined ? Effect.fail(new Refused(`there is no run '${id}' in ${runsRoot()}`)) : Effect.succeed(dir);
});

export type Kept = { readonly document: Run; readonly status: Status };

/** A run that this weef cannot read: its id, and the file and the reason. */
type Unreadable = { readonly run: string; readonly unreadable: string };

/** The document of a run, and where it stands by that. */
export const runOf = (id: string): Effect.Effect<Kept, Refused> => Effect.scoped(Effect.gen(function* () {
  const dir = yield* dirOf(id);
  // Asked first: a driver that ends after this has saved what is read next.
  const driven = isDriven(dir);
  const store = yield* openStore(dir, { readOnly: true });
  const kept = yield* Effect.fromResult(keptIn(store, id, driven));
  return kept ?? (yield* Effect.fail(new Refused(`there is no run in ${dir}`)));
}));

/** The run in an open store. Ask first whether it is driven. */
export function keptIn(store: Store, id: string, driven: boolean): Result.Result<Kept | undefined, Refused> {
  const loaded = store.load();
  if (Result.isFailure(loaded)) return Result.fail(loaded.failure);
  const document = loaded.success;
  if (document === undefined) return Result.succeed(undefined);
  const seen = view(document);
  const isSettled = store.isSettled();
  const state = !driven && (!isSettled || seen.state === "running" || store.waiting().length > 0) ? "interrupted" as const : seen.state === "over" && !isSettled ? "running" as const : seen.state;
  return Result.succeed({ document, status: { run: id, about: store.about, state, driven, view: seen, revision: document.revision ?? 0 } });
}

/** Whether a run is over with nothing left to do. This takes no view of it, and the view is most of what a run of many steps costs. */
const isDone = (id: string): Effect.Effect<boolean, Refused> => Effect.scoped(Effect.gen(function* () {
  const store = yield* openStore(yield* dirOf(id), { readOnly: true });
  return (yield* Effect.fromResult(store.load()))?.ended !== undefined && store.isSettled() && store.waiting().length === 0;
}));

/** What `say` makes of the newest `most` runs and of every older one that is not over, the newest first, with one line for each that this weef
 *  cannot read. `more` says how many older ones are left out. A fault over one run is that run's line here, and a fault to whoever asks for
 *  that run alone. */
export const newestRuns = <A>(most: number, say: (status: Status) => A): Effect.Effect<{ readonly rows: readonly (A | Unreadable)[]; readonly more: number }, Refused> => Effect.gen(function* () {
  const ids = yield* Effect.fromResult(runIds());
  const all = yield* Effect.forEach(ids, (run, at) => (at < most ? runOf(run) : Effect.flatMap(isDone(run), (is) => is ? Effect.succeed(undefined) : runOf(run))).pipe(
    Effect.map((kept): readonly (A | Unreadable)[] => kept === undefined ? [] : [say(kept.status)]),
    Effect.catch(({ message }) => Effect.succeed([{ run, unreadable: message }])),
    Effect.catchDefect((cause) => Effect.succeed([{ run, unreadable: `the run ${run} cannot be read: ${because(cause)}. The run is kept` }])),
  ));
  const rows = all.flatMap((one) => one);
  return { rows, more: ids.length - rows.length };
});

/** Whether a run is over, for its lane. One that is not there is. */
export const isOver = (id: string): Effect.Effect<boolean, Refused> => Effect.suspend(() =>
  runDirOf(id) === undefined ? Effect.succeed(true) : Effect.map(runOf(id), ({ status }) => status.state === "over"));

/** When a run began, when it last changed and when it ended. A time that the stored run does not have is left out: it is never
 *  made up. */
type Times = { readonly startedAtMs?: number; readonly changedAtMs?: number; readonly endedAtMs?: number };

/** Every instant that the document records of the run's work: its own, and those of each step and of each item of a fan-out. */
function recordedAtMs(seen: View): readonly (number | undefined)[] {
  return [
    seen.startedAtMs, "endedAtMs" in seen ? seen.endedAtMs : undefined,
    ...seen.steps.flatMap((step): readonly (number | undefined)[] => [
      "startedAtMs" in step ? step.startedAtMs : undefined, "endedAtMs" in step ? step.endedAtMs : undefined,
      ...(step.items ?? []).flatMap((item): readonly (number | undefined)[] =>
        ["startedAtMs" in item ? item.startedAtMs : undefined, "endedAtMs" in item ? item.endedAtMs : undefined]),
    ]),
  ];
}

/** When the agents and commands of the run last wrote what they print, and the end of an agent's round, in whole milliseconds. What cannot be
 *  read has no time. A look at the run writes nothing there. */
function writtenAtMs(dir: string): readonly number[] {
  const { rounds } = inRun(dir);
  const orNone = <T>(look: () => readonly T[]): readonly T[] => { try { return look(); } catch { return []; } };
  const files = [
    ...orNone(() => readdirSync(rounds)).flatMap((name) => ["stdout", "stderr", "exit"].map((file) => join(rounds, name, file))),
    ...orNone(() => readdirSync(dir)).filter((name) => /^command\..*\.(?:out|err)$/u.test(name)).map((name) => join(dir, name)),
  ];
  return files.flatMap((file) => orNone(() => [Math.floor(statSync(file).mtimeMs)]));
}

/** The three times of a run, from its document and, while it is not over, from what its steps are printing now. */
function timesOf(seen: View, dir: string | undefined): Times {
  const at = [...recordedAtMs(seen)];
  // A run that is over has no work left to print, and one whose document keeps no times is not given any from its files.
  if (seen.state !== "over" && seen.startedAtMs !== undefined && dir !== undefined) at.push(...writtenAtMs(dir));
  const known = at.filter((one): one is number => one !== undefined);
  const changedAtMs = known.length === 0 ? undefined : Math.max(...known);
  return {
    ...(seen.startedAtMs === undefined ? {} : { startedAtMs: seen.startedAtMs }),
    ...(changedAtMs === undefined ? {} : { changedAtMs }),
    ...("endedAtMs" in seen && seen.endedAtMs !== undefined ? { endedAtMs: seen.endedAtMs } : {}),
  };
}

type StepLine = {
  readonly state: StepView["state"];
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly waitsFor?: readonly string[];
  /** Until when an agent waits to be asked again, and why. */
  readonly retryAtMs?: number;
  readonly retryWhy?: string;
  readonly errorClass?: string;
  readonly error?: string;
  readonly items?: { readonly done: number; readonly total: number };
};

type Question = { readonly gate: string; readonly question?: string; readonly options?: readonly string[]; readonly default?: string; readonly dueAtMs?: number };

/** What a step answered in a reply: the output, or its head as JSON text when that is long, and the file it is in. */
type Answer = { readonly file: string } & ({ readonly output: unknown } | { readonly outputHead: string });

const OUTPUT_HEAD = 4000;

const answerOf = (output: unknown, file: string): Answer => {
  const text = JSON.stringify(output);
  // The cut may fall into a character of two halves, and the first half alone is no text.
  return text.length > OUTPUT_HEAD ? { outputHead: text.slice(0, OUTPUT_HEAD).replace(/[\uD800-\uDBFF]$/u, ""), file } : { output, file };
};

/** The answer of the step that the graph names as its result. A failed step may have left one that was refused, and that is none. */
function resultOf(document: Run, dir: string): Brief["result"] {
  const result = trace(document)?.["result"];
  if (!isObject(result) || typeof result["node"] !== "string" || result["status"] !== "done") return undefined;
  return { step: result["node"], ...answerOf(result["output"], nodeFile(dir, result["node"])) };
}

/** A run in the words that a person and a session act on. */
type Brief = Times & {
  readonly run: string;
  readonly name?: string;
  readonly on: string;
  /** `held` is a run with an open question, `interrupted` one whose driver is gone with something at work, and a run is `failed` while
   *  its failed steps stand, or once it is over. */
  readonly status: "running" | "held" | "interrupted" | Extract<View, { readonly state: "over" }>["verdict"];
  readonly why?: string;
  /** All the tokens the run metered. Absent when it metered none. */
  readonly spend?: number;
  readonly owner?: string;
  readonly laneKey?: string;
  readonly team?: string;
  readonly revision: number;
  readonly steps: Readonly<Record<string, StepLine>>;
  readonly questions?: readonly Question[];
  readonly failed?: readonly string[];
  readonly atWork?: readonly { readonly step: string; readonly why: string }[];
  /** The answer of the step that the graph names as its result, once the run is over and that step is done. */
  readonly result?: { readonly step: string } & Answer;
};

export const wordOf = ({ state, view }: Status): Brief["status"] => {
  if (view.state === "over") return state === "interrupted" ? state : state === "over" ? view.verdict : "running";
  const isIn = (word: StepView["state"]): boolean => view.steps.some((step) => step.state === word);
  if (state === "interrupted" && isIn("running")) return state;
  return isIn("asking") ? "held" : state === "interrupted" ? state : "running";
};

export function brief(status: Status, dir: string, document: Run): Brief {
  const { run, about: { harness, owner, laneKey, team }, view, revision } = status;
  const result = status.state === "over" ? resultOf(document, dir) : undefined;
  const lineOf = (step: StepView): StepLine => ({
    state: step.state,
    ...("startedAtMs" in step && step.startedAtMs !== undefined ? { startedAtMs: step.startedAtMs } : {}),
    ...("endedAtMs" in step && step.endedAtMs !== undefined ? { endedAtMs: step.endedAtMs } : {}),
    ...(step.state === "pending" && step.waitsFor.length > 0 ? { waitsFor: step.waitsFor } : {}),
    ...("retryAtMs" in step && step.retryAtMs !== undefined ? { retryAtMs: step.retryAtMs } : {}),
    ...("retryWhy" in step && step.retryWhy !== undefined ? { retryWhy: step.retryWhy } : {}),
    ...("errorClass" in step && step.errorClass !== undefined ? { errorClass: step.errorClass } : {}),
    ...("error" in step && step.error !== undefined ? { error: step.error } : {}),
    ...(step.items === undefined ? {} : { items: { done: step.items.filter(({ state }) => state === "done").length, total: step.items.length } }),
  });
  const questions = view.steps.flatMap((step): Question[] => step.state !== "asking" ? [] : [{
    gate: step.id, ...(step.question === undefined ? {} : { question: step.question }), ...(step.options === undefined ? {} : { options: step.options }),
    ...(step.defaultOption === undefined ? {} : { default: step.defaultOption }), ...(step.dueAtMs === undefined ? {} : { dueAtMs: step.dueAtMs }),
  }]);
  const failed = view.steps.filter(({ state }) => state === "failed").map(({ id }) => id);
  const atWork = leftNotes(dir);
  return {
    run, ...(view.name === undefined ? {} : { name: view.name }), on: harness, status: wordOf(status), ...(view.state === "over" ? { why: view.why } : {}),
    ...timesOf(view, dir),
    ...(view.spend === undefined ? {} : { spend: view.spend }),
    ...(owner === undefined ? {} : { owner }), ...(laneKey === undefined ? {} : { laneKey }), ...(team === undefined ? {} : { team }), revision,
    steps: Object.fromEntries(view.steps.map((step) => [step.id, lineOf(step)])),
    ...(questions.length === 0 ? {} : { questions }), ...(failed.length === 0 ? {} : { failed }),
    ...(atWork.length === 0 ? {} : { atWork }),
    ...(result === undefined ? {} : { result }),
  };
}

/** A run in full, with what each step that has an output answered, in the shape of a reply. `about.values` and `about.seed`
 *  stay in the store, for a later graph of the run; a reply omits them. */
export function detailed(status: Status, dir: string, document: Run) {
  const { about: { values: _values, seed: _seed, ...about } } = status;
  const printed = outputs(document);
  const atWork = leftNotes(dir);
  return {
    ...status, ...timesOf(status.view, dir), ...(atWork.length === 0 ? {} : { atWork }),
    view: {
      ...status.view,
      steps: status.view.steps.map((step) => {
        if (!printed.has(step.id)) return step;
        return { ...step, ...answerOf(printed.get(step.id), nodeFile(dir, step.id)) };
      }),
    },
    about,
  };
}

/** A run in one line of a list. */
export function lineOf(status: Status) {
  const { run, about: { harness, laneKey, owner, team }, view } = status;
  const gates = view.steps.filter((step) => step.state === "asking").map(({ id }) => id);
  return {
    run, ...(view.name === undefined ? {} : { name: view.name }), on: harness, status: wordOf(status),
    ...timesOf(view, runDirOf(run)),
    done: view.steps.filter((step) => step.state === "done").length, steps: view.steps.length,
    ...(view.spend === undefined ? {} : { spend: view.spend }),
    ...(gates.length === 0 ? {} : { gates }), ...(laneKey === undefined ? {} : { laneKey }), ...(team === undefined ? {} : { team }), ...(owner === undefined ? {} : { owner }),
  };
}
