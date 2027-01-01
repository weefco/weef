// The process that moves a run; it is detached, one for a run at a time (`takeDuty`), and leaves when the run is over or held.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import { drive, view, type Command, type Harness, type ProbeResult, type Prompt, type Receipt, type Run, type Want } from "@weefco/weef-core";
import { idIn, type Allowed } from "./approval.ts";
import { NO_FOLDER_FILES } from "./adapter.ts";
import { capOf, readConfig } from "./config.ts";
import { endLeft, runCheck, runCommand } from "./exec.ts";
import { harnessOf, sessionVariables } from "./harnesses.ts";
import { isObject } from "./json.ts";
import { enderOf, owes } from "./left.ts";
import { inRun, runDirOf, runIds, weefHome } from "./places.ts";
import { Refused } from "./refused.ts";
import { agentOf, endAll, roundsIn, stepOf } from "./rounds.ts";
import { dirOf, newestRuns } from "./runs.ts";
import { seatOf, seatsOf } from "./seats.ts";
import { carriesTask, withTexts } from "./steer.ts";
import { isDriven, openStore, takeDuty, type Store } from "./store.ts";
import { tellerOf } from "./tell.ts";

/** How often a driver looks for commands. */
const LOOK = "100 millis";
/** How often a process looks whether a run has moved. */
const WATCH = "50 millis";
/** How long a driver may take to come up before another is tried. */
const START = "3 seconds";

/** What a process of a run finds of it: the run's id, which tells a run it starts that it is nested, and for an agent the seat
 *  that it may lend. */
export const RUN_ENV = "WEEF_RUN";
export const SEAT_ENV = "WEEF_SEAT";

/** What `drive` is given for a run: its store, harness, checks, commands and seats; this process is set for that run from then on. */
export const harnessFor = (id: string, dir: string, store: Store): Effect.Effect<Harness & { readonly through: (isCalled: () => boolean) => Effect.Effect<void> }, Refused> => Effect.gen(function* () {
  const { adapter, args } = yield* harnessOf(store.about.harness);
  // Nothing that is started for the run is to take itself for the session that started this process.
  for (const name of yield* sessionVariables) delete process.env[name];
  // Nor is it to use another home of its harness than the run was started with, whoever starts this process.
  const { home } = store.about;
  if (adapter.home !== undefined) {
    if (home === undefined) delete process.env[adapter.home];
    else process.env[adapter.home] = home;
  }
  let config = yield* readConfig;
  const { seen, rounds: root } = inRun(dir);
  const vars = { ...adapter.vars?.({ id, runDir: seen, home }), WEEF_RUN_DIR: seen, WEEF_RUN_ID: id, [RUN_ENV]: id };
  Object.assign(process.env, vars);
  // A command or a check is of this run, and is lent no seat of whoever started it.
  delete process.env[SEAT_ENV];
  const ender = enderOf(dir, adapter, home);
  const rounds = roundsIn(root, adapter, args, ({ key }) => ({ ...process.env, [SEAT_ENV]: seatOf(dir, key) }), home, ender?.ending);
  /** The stored run as it is now; a document core refuses is a refusal of this run, not a fault of the driver. */
  const loadRun = (): Run | undefined => {
    const loaded = store.load();
    if (Result.isFailure(loaded)) throw loaded.failure;
    return loaded.success;
  };
  /** A prompt as it goes out: before a task stands what the harness holds its agent to, and in it what was written to the step. */
  const outgoing = (prompt: Prompt): Prompt => {
    const { key, text, launch } = prompt;
    const out = withTexts(prompt, store, rounds.isNew(prompt));
    const nodes: unknown = loadRun()?.launch.graph["nodes"];
    const step = Array.isArray(nodes) ? nodes.filter(isObject).find((node) => node["id"] === stepOf(key)) : undefined;
    const rules = step === undefined || !carriesTask(text, launch.prompt) ? [] : adapter.rules?.(agentOf(key, launch), step) ?? [];
    return rules.length === 0 ? out : { ...out, text: [...rules, out.text].join("\n\n") };
  };
  /** The names of the variables that the command of a step is allowed. The doors have seen to it: a run whose document came another way has none. */
  const variablesFor = (step: string): readonly string[] | undefined => {
    const run = loadRun();
    const command = run === undefined ? undefined : idIn(run.launch.graph, step);
    return command === undefined ? undefined : store.variablesFor(command);
  };
  const isAllowed = (step: string): boolean => variablesFor(step) !== undefined;
  return {
    through: (isCalled) => ender?.through(isCalled) ?? Effect.void,
    load: () => {
      const run = loadRun();
      if (run !== undefined) ender?.loaded(run);
      return run;
    },
    save: (run) => { ender?.storing(run, rounds.hasEnded); store.save(run); },
    send: async (prompt) => { await ender?.ready(prompt.key); return rounds.send(outgoing(prompt)); },
    resumes: (key) => rounds.resumes(key),
    ...(adapter.unkept === undefined ? {} : { unkept: adapter.unkept(seen) }),
    // What a dead driver has left of its commands is of no use: one that is still wanted is run again from its start.
    rejoin: async () => { await Effect.runPromise(endLeft(realpathSync(dir))); return rounds.rejoin(); },
    probe: async ({ command, ...probe }, unwanted) => {
      if (command === undefined) return Effect.runPromise(runCheck(dir, probe, variablesFor(probe.gate), vars));
      const exit = await Effect.runPromiseExit(runCommand({ dir, runDir: seen, isAllowed, vars }, { ...probe, command }), { signal: unwanted });
      if (Exit.isSuccess(exit)) return { ...NOTHING, command: exit.value };
      // Nobody reads what became of a command that is not wanted any more.
      if (Cause.hasInterruptsOnly(exit.cause)) return NOTHING;
      throw Cause.squash(exit.cause);
    },
    seats: seatsOf({
      dir, roundDir: rounds.dirOf, lender: store.about.lender, paceMs: (config.paceS ?? adapter.paceS ?? 0) * 1000,
      cap: () => {
        // What the owner changes holds for runs that are at work; a file that he is not through with changes nothing.
        config = Effect.runSync(Effect.orElseSucceed(readConfig, () => config));
        return capOf(config);
      },
    }),
  };
});

const NOTHING: ProbeResult = { lastExit: null, stdoutTail: "", stderrTail: "" };

/** Drives a run until it is over or only a person can move it. Nothing when another process does. */
export const driveRun = (id: string): Effect.Effect<Want | undefined, Refused> => Effect.scoped(Effect.gen(function* () {
  const dir = yield* dirOf(id);
  const store = yield* openStore(dir);
  // Its harness is made before the run is taken: one that cannot be made leaves before the lock is taken.
  const harness = yield* harnessFor(id, dir, store);
  if (!(yield* takeDuty(dir, "driver"))) return undefined;
  const teller = yield* tellerOf(id, dir, store);
  const stored = yield* Effect.fromResult(store.load());
  const isCalled = (): boolean => store.waiting().length > 0;
  // A command that waits may be the answer to a question that the owner has not heard: it is carried out first.
  if (stored !== undefined && !isCalled()) teller.saved(stored);
  const save = (run: Run): void => { harness.save(run); teller.saved(run); };
  for (;;) {
    const wanted = yield* driven(id, dir, store, { ...harness, save });
    // One that came as the drive ended is carried out before this process lets go.
    if (isCalled()) continue;
    // The check of a gate that was answered while it ran is still at work.
    yield* endLeft(realpathSync(dir));
    yield* harness.through(isCalled);
    if (isCalled()) continue;
    store.settle();
    // The owner hears of the end once it is settled, also when this driver took up a run that another one left over.
    const ended = yield* Effect.fromResult(store.load());
    if (ended !== undefined) teller.saved(ended);
    yield* teller.through(isCalled);
    if (isCalled()) continue;
    return wanted;
  }
}));

const driven = (id: string, dir: string, store: Store, harness: Harness): Effect.Effect<Want, Refused> => Effect.suspend(() => {
  const offered = new Set<string>();
  let take: ((command: Command) => void) | undefined;
  const offer = (): void => {
    // Until `drive` has loaded the run it takes none, and one that is offered then would be lost.
    if (take === undefined) return;
    for (const command of store.waiting()) {
      if (offered.has(command.id)) continue;
      offered.add(command.id);
      take(command);
    }
  };
  const real = realpathSync(dir);
  const none = (): Run => { throw new Error(`the store of run ${id} has no run in it`); };
  const isGone = (): boolean => !existsSync(inRun(dir).store);
  // Somebody removed the run: nothing it does can be kept, and nobody could stop its agents any more.
  const ending = Effect.suspend(() => {
    endAll(inRun(dir).rounds);
    return Effect.andThen(endLeft(real, true), Effect.fail(new Refused(`the run in ${dir} is gone`, 4)));
  });
  const moving = Effect.promise(() => drive({ ...harness, commands: (taker) => { take = taker; offer(); } }, none)).pipe(
    // A removal makes the drive fail as well, for a file that has no folder any more, and that may come before the next look.
    Effect.catchCause((cause) => isGone() ? ending : Effect.failCause(cause)),
  );
  const looking = Effect.suspend(() => isGone() ? ending : Effect.sync(offer));
  return Effect.raceFirst(moving, Effect.andThen(Effect.repeat(looking, Schedule.spaced(LOOK)), Effect.never));
});

/** How long the log of a run is now: what a driver that starts next says stands behind it. */
const logEnd = (dir: string): number => statSync(inRun(dir).log, { throwIfNoEntry: false })?.size ?? 0;

/** The reason a driver gave for its end, as the start of a sentence: the first `weef: ...` line behind `from` in the log. */
const reasonIn = (dir: string, from: number): string => {
  const { log } = inRun(dir);
  const lines = existsSync(log) ? readFileSync(log).subarray(from).toString("utf8").split("\n").map((line) => line.trim()) : [];
  const said = lines.find((line) => line.startsWith("weef: "))?.slice(6) ?? "";
  return said === "" ? "" : `${said.replace(/[.;]$/u, "")}; `;
};

/** Starts a driver that outlives this process, and answers once one has the run, or had it and is through. */
export const startDriver = (id: string): Effect.Effect<void, Refused> => Effect.gen(function* () {
  const dir = yield* dirOf(id);
  const file = inRun(dir).log;
  const from = logEnd(dir);
  const log = openSync(file, "a");
  const child = spawn(process.execPath, [...NO_FOLDER_FILES, join(import.meta.dirname, "cli.ts"), "drive", "--run", id], { detached: true, stdio: ["ignore", log, log], cwd: dir, env: { ...process.env, WEEF_HOME: weefHome() } });
  child.unref();
  closeSync(log);
  yield* Effect.sync(() => child.exitCode !== null || child.signalCode !== null || isDriven(dir)).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced(WATCH) }), Effect.timeoutOption(START));
  if (child.exitCode !== null && child.exitCode !== 0) {
    yield* Effect.fail(new Refused(`the driver of run ${id} has given up: ${reasonIn(dir, from)}see ${file}. The run is kept`, 4));
  }
});

/** Starts a driver for every run that has lost its own, and for one that is over and still names what could not be ended; a run
 *  that cannot be read is not going and is not started. */
export const tick: Effect.Effect<{ readonly going: number; readonly started: readonly string[]; readonly refused?: readonly { readonly run: string; readonly reason: string }[] }, Refused> = Effect.gen(function* () {
  const { rows } = yield* newestRuns(0, ({ run, state }) => ({ run, state }));
  const going = rows.flatMap((one) => "state" in one && (one.state === "running" || one.state === "interrupted") ? [one] : []);
  const lost = going.filter(({ state }) => state === "interrupted").map(({ run }) => run);
  const rest = new Set([...going, ...rows.filter((one) => "unreadable" in one)].map(({ run }) => run));
  for (const run of yield* Effect.fromResult(runIds())) if (!rest.has(run) && owes(runDirOf(run) ?? "")) lost.push(run);
  // One that no driver can move is named, and keeps no other from starting.
  const tried = yield* Effect.forEach(lost, (run) => Effect.map(Effect.result(startDriver(run)), (done) => ({ run, done })));
  const started = tried.filter(({ done }) => Result.isSuccess(done)).map(({ run }) => run);
  const refused = tried.flatMap(({ run, done }) => Result.isFailure(done) ? [{ run, reason: done.failure.message }] : []);
  return { going: going.length, started, ...(refused.length === 0 ? {} : { refused }) };
});

/** So many drivers may die one after the other before whoever waits for them is told. */
const MOST_LOST = 5;

/** Keeps a run driven for somebody who waits for it, and refuses one that gets no further because every driver of it dies. */
export function keeper(id: string, dir: string): (run: Run) => Effect.Effect<void, Refused> {
  let lost = 0;
  let last = "";
  let from = 0;
  // The last reason that one of them gave: on a slow machine the last driver may have said nothing yet.
  let why = "";
  return (run) => Effect.suspend(() => {
    if (isDriven(dir)) return Effect.void;
    const stands = JSON.stringify(run);
    const isSame = stands === last;
    lost = isSame ? lost + 1 : 1;
    why = isSame ? reasonIn(dir, from) || why : "";
    last = stands;
    if (lost > MOST_LOST) return Effect.fail(new Refused(`${String(MOST_LOST)} drivers of run ${id} have died one after the other: ${why}see ${inRun(dir).log}. The run is kept, and so is what it was told`, 4));
    from = logEnd(dir);
    return startDriver(id);
  });
}

type Telling = Command extends infer C ? C extends Command ? Omit<C, "id"> : never : never;

/** How long somebody who tells a run something waits to hear what became of it. */
const HEARD_S = 60;

/** Tells a run something and answers what became of it; the command is kept first, so it is carried out even when this process ends now.
 *  `allowed` are the commands that somebody allows with it. */
export const tellRun = (id: string, telling: Telling, allowed: readonly Allowed[] = []): Effect.Effect<Receipt, Refused> => Effect.scoped(Effect.gen(function* () {
  const dir = yield* dirOf(id);
  const store = yield* openStore(dir);
  const command = { ...telling, id: randomUUID() } as Command;
  store.leave(command, allowed);
  const keep = keeper(id, dir);
  const look = Effect.gen(function* () {
    const run = yield* Effect.fromResult(store.load());
    if (run === undefined) return undefined;
    const receipt = run.receipts?.[command.id];
    if (receipt !== undefined && (view(run).state !== "over" || store.isSettled())) return receipt;
    return yield* Effect.as(keep(run), undefined);
  });
  const heard = yield* look.pipe(Effect.repeat({ until: (receipt) => receipt !== undefined, schedule: Schedule.spaced(WATCH) }), Effect.timeoutOption(`${HEARD_S} seconds`));
  if (heard._tag === "Some" && heard.value !== undefined) return heard.value;
  return yield* Effect.fail(new Refused(`nothing has carried it out in ${String(HEARD_S)} s. It is kept, and the next driver will; see ${inRun(dir).log}`, 4));
}));
