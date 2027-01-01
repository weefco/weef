// What the agents of a run leave running in their harness, outside their own programs. The folder of a round that weef ends, and of every round
// of a run that is stopped, has a file `left` from before the run is stored like that until the harness has ended it all: empty while
// that is still to be done, else why it could not be, with the time at which it first could not. So whoever drives the run next, or
// `weef tick`, finds what is to be done however a driver ends. The time of a file `cut` is when weef ended the program of the round.
import { existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { want, type Run, type Want } from "@weefco/weef-core";
import type { Adapter, EndedSession } from "./adapter.ts";
import { inRun } from "./places.ts";
import { because } from "./refused.ts";
import { hears, roundIn, roundLives, sentIn, stepOf, textIn, timeOf, type Sent } from "./rounds.ts";

/** How long a harness has for its answer, and how long its turn may outlast the program that weef ended: what its session starts
 *  later is somebody else's. */
const LIMIT_MS = 10_000;
const LATE = "the harness did not answer in 10 seconds";
/** How long what could not be ended is worth a driver of its own. */
const TRIES_MS = 86_400_000;
const pause = (): Promise<void> => new Promise((done) => { setTimeout(done, 50); });
export const STILL = "still being ended";

const LEFT = "left";
const CUT = "cut";

/** The rounds that carry `left`, by their folders, none in a folder that cannot be read. */
function marked(dir: string): readonly { readonly name: string; readonly at: string; readonly text: string; readonly isOld: boolean }[] {
  const root = inRun(dir).rounds;
  // It may go in this moment, and a run whose rounds cannot be read has lost its own clean-up only.
  const orNone = <T>(read: () => readonly T[]): readonly T[] => { try { return read(); } catch { return []; } };
  return orNone(() => readdirSync(root)).flatMap((name) => orNone(() => {
    const at = join(root, name);
    return [{ name, at, text: readFileSync(join(at, LEFT), "utf8"), isOld: Date.now() - (timeOf(at, LEFT) ?? 0) > TRIES_MS }];
  }));
}

/** Whether another try is worth a driver. Who drives the run for another reason tries all the same. */
export const owes = (dir: string): boolean => marked(dir).some(({ isOld }) => !isOld);

/** The steps that may have something at work in the harness, and why it is not ended: `STILL` while any of it is being ended. */
export function leftNotes(dir: string): readonly { readonly step: string; readonly why: string }[] {
  const steps = new Map<string, string>();
  for (const { name, text, isOld } of marked(dir)) {
    const step = stepOf(decodeURIComponent(name));
    if (text === "") steps.set(step, STILL);
    else if (!steps.has(step)) steps.set(step, isOld ? `given up after a day, and what it left may still run: ${text}` : text);
  }
  return [...steps].map(([step, why]) => ({ step, why }));
}

/** Has the harness end what the agents of a run leave, beside all else that its driver does. Nothing for a harness that cannot. */
export function enderOf(dir: string, adapter: Adapter, home: string | undefined) {
  if (adapter.talk?.endLeft === undefined) return undefined;
  const { endLeft } = adapter.talk;
  const root = inRun(dir).rounds;
  const known = new Map<string, Sent>();
  const sent = (): readonly Sent[] => sentIn(root, known);
  const at = (id: string, file = ""): string => join(roundIn(root, id), file);
  const mark = (id: string): void => { writeFileSync(at(id, LEFT), ""); };
  /** What is started in the session of a round later than this is not the round's. A disk may tell the time in whole seconds. */
  const endOf = (id: string): number => {
    const over = timeOf(at(id), "exit");
    return over === undefined ? (timeOf(at(id), CUT, "stdout", "pid") ?? Date.now()) + LIMIT_MS : over + 1000;
  };
  /** The run as it is stored, and what it wants. */
  let stored: Run | undefined;
  let was: Pick<Want, "prompts" | "waiting"> = { prompts: [], waiting: [] };

  async function pass(): Promise<void> {
    // One that carries the file and lives is about to be ended, and could start something behind the pass until then.
    while (marked(dir).some((one) => roundLives(one.at))) await pause();
    const all = sent();
    const heard = hears(root, adapter);
    const sessions = new Map<string, EndedSession>();
    const rounds: { readonly id: string; readonly session: string }[] = [];
    // A slow harness may not get to all of them: those that were at work come first, and then the newest.
    const order = all.filter(({ id }) => existsSync(at(id, LEFT))).map((one) => ({ ...one, wasOver: Number(existsSync(at(one.id, "exit"))) }))
      .sort((one, other) => one.wasOver - other.wasOver || other.nth - one.nth);
    for (const { id, key, nth, launch: { profile } } of order) {
      const mine = all.filter((one) => one.key === key);
      // One that was ended before it named its session had been asked again in the last.
      const session = mine.filter((one) => one.nth <= nth).map((one) => heard(one.id).session).findLast((one) => one !== undefined);
      if (session === undefined) { rmSync(at(id, LEFT)); continue; }
      rounds.push({ id, session });
      const next = mine.find((one) => one.nth > nth);
      const beforeMs = Math.min(endOf(id), next === undefined ? Infinity : timeOf(at(next.id), "prompt.json") ?? Infinity);
      sessions.set(session, { id: session, ...(home === undefined ? {} : { home }), ...(profile === undefined ? {} : { profile }), beforeMs: Math.max(beforeMs, sessions.get(session)?.beforeMs ?? 0) });
    }
    if (rounds.length === 0) return;
    const asked = Effect.tryPromise({ try: () => endLeft([...sessions.values()]), catch: because }).pipe(
      Effect.timeoutOrElse({ duration: LIMIT_MS, orElse: () => Effect.fail(LATE) }),
      Effect.catch((why) => Effect.succeed([...sessions.keys()].map((session) => ({ session, why })))),
    );
    const answers = new Map((await Effect.runPromise(asked)).map(({ session, why }) => [session, why]));
    for (const { id, session } of rounds) {
      const why = answers.has(session) ? answers.get(session) : "the harness gave no answer";
      if (why === undefined) { rmSync(at(id, LEFT)); continue; }
      const since = (textIn(root, id, LEFT) === "" ? undefined : timeOf(at(id), LEFT)) ?? Date.now();
      writeFileSync(at(id, LEFT), why);
      utimesSync(at(id, LEFT), since / 1000, since / 1000);
    }
  }

  let isBusy = false;
  let isAsked = false;
  /** One pass at a time: a stop marks many rounds at once, and they go in one call. */
  const start = (): void => {
    isAsked = true;
    if (isBusy) return;
    isBusy = true;
    setTimeout(() => {
      void (async () => { while (isAsked) { isAsked = false; await pass(); } })()
        // The files of a pass that fails stand, and somebody may have removed the run.
        .catch(() => {}).finally(() => { isBusy = false; });
    }, 0);
  };

  return {
    /** Comes once this process has the run, as it is stored. */
    loaded: (run: Run): void => {
      [stored, was] = [run, want(run)];
      const wanted = new Set(was.prompts.map(({ id }) => id));
      const goesOn = new Set([...was.prompts, ...was.waiting].map(({ key }) => key));
      for (const { id, key } of sent()) {
        if (!goesOn.has(key) || textIn(root, id, LEFT) !== "" || existsSync(at(id, CUT))) continue;
        // The last driver died before it stored the end of this agent, which may come out otherwise now: it marked a round that is wanted
        // yet, or that was over by then. One that was at work then and is not wanted was cut off, and that is stored.
        if (wanted.has(id) || (timeOf(at(id), "exit") ?? Infinity) <= (timeOf(at(id), LEFT) ?? 0)) rmSync(at(id, LEFT));
      }
      if (marked(dir).length > 0) start();
    },
    /** Comes before the run is stored, and marks the rounds of each agent that it ends. An agent that ended by itself keeps what it left,
     *  but for one of a stopped run: `hasEnded` says whether the run has heard of the end of a round. */
    storing: (run: Run, hasEnded: (id: string) => boolean): void => {
      const now = want(run);
      const stops = run.wave.stopped === true;
      const isFirst = stops && stored?.wave.stopped !== true;
      const goesOn = new Set(now.prompts.map(({ id }) => id));
      const stays = new Set([...now.prompts, ...now.waiting].map(({ key }) => key));
      // A command ends an agent also when its round has ended by itself in that moment.
      const told = Object.entries(run.receipts ?? {}).flatMap(([id, receipt]) => id in (stored?.receipts ?? {}) || !("ended" in receipt) ? [] : receipt.ended ?? []).map((one) => typeof one === "string" ? one : `${one.step}#${String(one.item ?? 0)}`);
      const cut = [
        ...was.prompts.filter(({ id, key }) => !goesOn.has(id) && (!hasEnded(id) || (!stays.has(key) && (stops || told.includes(key.replace(/@\d+$/u, "")))))),
        ...was.waiting.filter(({ key }) => !stays.has(key)),
      ];
      const ended = !isFirst && cut.length === 0 ? [] : sent().filter(({ id, key }) => cut.some((one) => one.id === id) || (!stays.has(key) && (isFirst || cut.some((one) => one.key === key))));
      for (const { id } of ended) mark(id);
      [stored, was] = [run, now];
      // Nobody drives a run that is over or held, so what could not be ended is tried once more.
      if (ended.length > 0 || ((now.result !== undefined || now.held) && marked(dir).length > 0)) start();
    },
    /** Comes before weef ends the program of a round, which has its mark by then, but for one that the host ends at its turn limit. */
    ending: (id: string): void => {
      writeFileSync(at(id, CUT), "");
      if (existsSync(at(id, LEFT))) return;
      mark(id);
      start();
    },
    /** Until all is ended that can be, or the harness has had its time, or somebody calls: the driver may leave then. */
    through: (isCalled: () => boolean): Effect.Effect<void> => Effect.sync(() => !isBusy || isCalled()).pipe(
      Effect.repeat({ until: (is) => is, schedule: Schedule.spaced("50 millis") }),
      Effect.timeoutOption(LIMIT_MS),
      Effect.andThen(Effect.sync(() => { if (!isCalled()) for (const one of marked(dir)) if (one.text === "") writeFileSync(join(one.at, LEFT), LATE); })),
    ),
    /** Comes before an agent is asked: what its last round left is to be gone by then, unless the harness takes too long. */
    ready: async (key: string): Promise<void> => {
      const last = sent().findLast((one) => one.key === key);
      while (isBusy && last !== undefined && textIn(root, last.id, LEFT) === "" && Date.now() < endOf(last.id)) await pause();
    },
  };
}
