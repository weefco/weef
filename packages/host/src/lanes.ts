// Which run a lane has: a lane is a key that a starter gives, and while its run is not over, another start with the key gets that run
// and starts nothing; however the run ended, the lane is free then.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { makeDir, weefHome } from "./places.ts";
import { because, Refused } from "./refused.ts";

/** How long a process waits for its turn. One that has it stores one new run. */
const TURN_MS = 30_000;
const FORMAT = 1;

const tableFile = (): string => join(weefHome(), "lanes.sqlite");
/** A file of its own, for the table is written while the lock on this one is held. */
const lockFile = (): string => join(weefHome(), "lanes.lock.sqlite");

/** The run that the lane holds, or nothing. */
const heldRun = (table: DatabaseSync, key: string): string | undefined => {
  const row = table.prepare("SELECT run FROM lane WHERE key = ?").get(key);
  return row === undefined ? undefined : String(row["run"]);
};

/** A connection to one of the lanes' files, or a refusal that names it. */
const openLanes = (file: string, waitMs: number): Effect.Effect<DatabaseSync, Refused> => Effect.try({
  try: () => new DatabaseSync(file, { timeout: waitMs }),
  catch: (why) => new Refused(`${file} cannot be opened: ${because(why)}`, 2, "home_unwritable"),
});

/** A write to the lanes table, or a refusal that names its file. */
const written = <A>(doing: () => A): Effect.Effect<A, Refused> => Effect.try({
  try: doing,
  catch: (why) => new Refused(`the lanes file ${tableFile()} cannot be written: ${because(why)}`, 2, "home_unwritable"),
});

function formatOf(table: DatabaseSync): number {
  const format = Number(table.prepare("PRAGMA user_version").get()?.["user_version"]);
  if (format > FORMAT) throw new Refused(`the lanes file ${tableFile()} is in format ${String(format)}, and this weef reads ${String(FORMAT)}: a newer weef made it`, 2, "store_newer");
  return format;
}

/** A file from before this number is 1 once it is written. */
function tableIn(table: DatabaseSync): void {
  table.exec("BEGIN IMMEDIATE");
  try {
    const format = formatOf(table);
    table.exec(`CREATE TABLE IF NOT EXISTS lane (key TEXT PRIMARY KEY, run TEXT NOT NULL)${format === 0 ? `; PRAGMA user_version = ${String(FORMAT)}` : ""}`);
    table.exec("COMMIT");
  } catch (cause) {
    try { table.exec("ROLLBACK"); } catch { /* SQLite ended the transaction already, and the first error is the reason */ }
    throw cause;
  }
}

/** A connection to the lanes table for as long as `use` needs it. */
function withTable<A, E>(use: (table: DatabaseSync) => Effect.Effect<A, E>): Effect.Effect<A, E | Refused> {
  return Effect.acquireUseRelease(
    openLanes(tableFile(), TURN_MS),
    (table) => Effect.flatMap(Effect.try({
      try: () => { tableIn(table); },
      catch: (why) => why instanceof Refused ? why : new Refused(`the lanes file ${tableFile()} cannot be written: ${because(why)}`, 2, "home_unwritable"),
    }), () => use(table)),
    (table) => Effect.sync(() => { table.close(); }),
  );
}

/** The last run that was started with the key, whether it is over or not. */
export function runOf(key: string): Effect.Effect<string | undefined, Refused> {
  return Effect.suspend(() => {
    if (!existsSync(tableFile())) return Effect.succeed(undefined);
    return withTable((table) => Effect.sync(() => heldRun(table, key)));
  });
}

/** Gives the lane to the run `id`, which `store` stores; when the lane has a run that is not over, its id is the answer, and one
 *  process at a time is in here. */
export function takeLane<E>(
  key: string,
  id: string,
  store: Effect.Effect<void, E>,
  isOver: (id: string) => Effect.Effect<boolean, Refused>,
): Effect.Effect<string | undefined, E | Refused> {
  return Effect.suspend(() => {
    try {
      makeDir(weefHome());
    } catch (why) {
      return Effect.fail(new Refused(`${weefHome()} cannot be made: ${because(why)}`, 2, "home_unwritable"));
    }
    return Effect.acquireUseRelease(
      // SQLite gives the lock back however its process ends.
      openLanes(lockFile(), TURN_MS),
      (turn) => Effect.suspend(() => {
        try {
          turn.exec("BEGIN EXCLUSIVE");
        } catch (cause) {
          if (cause instanceof Error && /locked/u.test(cause.message)) {
            return Effect.fail(new Refused(`other starts have had the lanes for ${String(TURN_MS / 1000)} s: nothing was started, try again`));
          }
          return Effect.fail(new Refused(`the lanes file ${lockFile()} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`));
        }
        return withTable((table) => Effect.gen(function* () {
          const held = heldRun(table, key);
          if (held !== undefined) {
            const over = yield* isOver(held);
            if (!over) return held;
          }
          // The lane has the name of its run before the run is there; a store that fails takes that name back.
          yield* written(() => { table.prepare("INSERT INTO lane VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET run = excluded.run").run(key, id); });
          yield* Effect.catch(store, (cause) => Effect.andThen(
            written(() => { table.prepare("DELETE FROM lane WHERE key = ? AND run = ?").run(key, id); }),
            Effect.fail(cause),
          ));
          return undefined;
        }));
      }),
      (turn) => Effect.sync(() => { turn.close(); }),
    );
  });
}
