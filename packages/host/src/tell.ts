// Tells the owner of a run what is new, while this process drives it: the mark for `inbox` is left first, and both ways hold the duty of
// the `teller` until what they told is kept as sent, so only what a process told as it died is told again.
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import type { Notice, Run } from "@weefco/weef-core";
import { wayTo } from "./harnesses.ts";
import { dueIn, leaveMark, wordsOf } from "./news.ts";
import { takeDuty, type Store } from "./store.ts";

/** A failed try is repeated after this long, doubling up to the longest; something new is told at once. */
const FIRST_MS = 1000;
const LONGEST_MS = 30_000;
/** How long news waits for the turn of a session to end, or for `inbox`. After that it queues behind the turn. */
const TURN_MS = 600_000;
/** How long a driver that has nothing else to do goes on trying a session that it cannot reach. */
const STAY_MS = 15_000;
const LOOK = "100 millis";

type Teller = {
  /** Tells what is new in a run that was loaded or saved. It returns at once, and no failure leaves it. */
  readonly saved: (run: Run) => void;
  /** Until the owner has heard everything or cannot be reached, or `called` says that the driver is needed. */
  readonly through: (called: () => boolean) => Effect.Effect<void>;
};

const until = (is: () => boolean): Effect.Effect<unknown> => Effect.repeat(Effect.sync(is), { until: (so) => so, schedule: Schedule.spaced(LOOK) });

/** The same for the same notices of the same run. A prompt that a dead driver has sent is sent again under the same id, and is one. */
const promptId = (id: string, notices: readonly Notice[]): string => `weef-${createHash("sha256").update(JSON.stringify([id, ...notices.map((notice) => notice.id)])).digest("hex").slice(0, 40)}`;

/** The telling ends with the scope. */
export const tellerOf = (id: string, dir: string, store: Store): Effect.Effect<Teller, never, Scope.Scope> => Effect.gen(function* () {
  const { owner } = store.about;
  const way = owner === undefined ? undefined : yield* wayTo(owner);
  if (way === undefined) return { saved: (run) => { leaveMark(run, store); }, through: () => Effect.void };
  const { talk, to } = way;
  let run: Run | undefined;
  let last = "";
  /** Counts what is new, and not each time that the run is saved. */
  let news = 0;
  let busySinceMs: number | undefined;
  let complaint = "";
  const due = (): readonly Notice[] => run === undefined ? [] : dueIn(run, store);

  /** One try. Whether it told what was due. */
  const attempt = Effect.scoped(Effect.gen(function* () {
    // A lock that cannot be read means this process tells nothing now.
    if (!(yield* Effect.orElseSucceed(takeDuty(dir, "teller"), () => false))) return false;
    let notices: readonly Notice[] = [];
    const mayQueue = busySinceMs !== undefined && Date.now() - busySinceMs > TURN_MS;
    const got = yield* Effect.tryPromise({
      try: () => talk.prompt(to, () => {
        notices = due();
        return run === undefined || notices.length === 0 ? undefined : { text: wordsOf(run, id, dir, notices, talk.callOf), id: promptId(id, notices) };
      }, mayQueue),
      catch: (cause) => cause instanceof Error ? cause.message : String(cause),
    });
    busySinceMs = got === "busy" ? busySinceMs ?? Date.now() : undefined;
    if (got === "taken") store.markSent(notices.map((notice) => notice.id));
    return got === "taken";
  })).pipe(Effect.catch((why) => Effect.sync(() => {
    busySinceMs = undefined;
    if (why !== complaint) process.stderr.write(`weef: ${String(owner)} was not told: ${why}\n`);
    complaint = why;
    return false;
  })));

  yield* Effect.forkScoped(Effect.gen(function* () {
    for (let waitMs = FIRST_MS; ;) {
      const heard = news;
      if (due().length === 0) {
        yield* until(() => news !== heard);
        waitMs = FIRST_MS;
      } else if (yield* attempt) waitMs = FIRST_MS;
      else {
        const again = Date.now() + waitMs;
        yield* until(() => news !== heard || Date.now() >= again);
        waitMs = news === heard ? Math.min(2 * waitMs, LONGEST_MS) : FIRST_MS;
      }
    }
  }));

  return {
    saved: (saved) => {
      run = saved;
      leaveMark(saved, store);
      const ids = due().map((notice) => notice.id).join("\n");
      if (ids !== last) news += 1;
      last = ids;
    },
    through: (called) => Effect.suspend(() => {
      const end = Date.now() + STAY_MS;
      return Effect.asVoid(until(() => due().length === 0 || called() || (busySinceMs === undefined && Date.now() >= end)));
    }),
  };
});
