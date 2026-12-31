// The agent seats that all runs of this host share, in one SQLite file among the runs: a seat stands while a process drives its run
// (`isDriven`) or the process of its round lives (`roundLives`), and is free otherwise, so nothing is cleaned up after a kill.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Want } from "@weefco/weef-core";
import { makeDir, poolFile } from "./places.ts";
import { roundLives } from "./rounds.ts";
import { isDriven } from "./store.ts";
import { Refused } from "./refused.ts";

export type Pool = {
  /** The folder of the run. */
  readonly dir: string; readonly roundDir: (promptId: string) => string;
  /** The seat of the agent that started this run. */
  readonly lender: string | undefined;
  /** How many agents of all runs may work at once. `Infinity` is no limit. It is asked each time. */
  readonly cap: () => number;
  /** How far apart agents start, whatever run they are of. */
  readonly paceMs: number;
};
export const seatOf = (dir: string, key: string): string => `${dir} ${key}`;

type Row = { readonly seat: string; readonly run: string; readonly since: number; taken: 0 | 1; readonly round: string | null; readonly lender: string | null };

/** `round` is the folder of the round the seat was last used for, `lender` the seat of the agent that started the run, `opens` when
 *  the next agent may start and `looked` when the dead were last sought. */
const TABLES = `
CREATE TABLE IF NOT EXISTS seat (nth INTEGER PRIMARY KEY, seat TEXT NOT NULL UNIQUE, run TEXT NOT NULL, since INTEGER NOT NULL, taken INTEGER NOT NULL, round TEXT, lender TEXT);
CREATE TABLE IF NOT EXISTS pool (id INTEGER PRIMARY KEY CHECK (id = 1), opens INTEGER NOT NULL, looked INTEGER NOT NULL);
INSERT INTO pool VALUES (1, 0, 0) ON CONFLICT DO NOTHING;`;

const BUSY_MS = 10_000;
/** How often anybody looks for seats and places in the line whose processes are gone. */
const LOOK_MS = 1000;
const FORMAT = 1;

function formatOf(db: DatabaseSync, file: string): number {
  const format = Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
  if (format > FORMAT) {
    throw new Refused(`the seats pool ${file} is in format ${String(format)}, and this weef reads ${String(FORMAT)}: a newer weef made it`, 2, "store_newer");
  }
  return format;
}

function poolDb(file: string): DatabaseSync {
  try {
    return new DatabaseSync(file, { timeout: BUSY_MS });
  } catch (cause) {
    throw new Refused(`the seats pool ${file} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

function poolReady(db: DatabaseSync, file: string): void {
  try {
    if (formatOf(db, file) === FORMAT) return;
    db.exec("BEGIN IMMEDIATE");
    if (formatOf(db, file) === 0) {
      db.exec(TABLES);
      db.exec(`PRAGMA user_version = ${String(FORMAT)}`);
    }
    db.exec("COMMIT");
  } catch (cause) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite ended the transaction already, and the first error is the reason */ }
    throw cause instanceof Refused ? cause : new Refused(`the seats pool ${file} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** Who in the line may have a seat now, first come first served; a lent seat counts once, for the borrower. */
function served(rows: readonly Row[], cap: number): readonly Row[] {
  const taken = new Set(rows.filter((row) => row.taken === 1).map(({ seat }) => seat));
  const lent = new Set(rows.flatMap(({ taken: has, lender }) => has === 1 && lender !== null && taken.has(lender) ? [lender] : []));
  let used = taken.size - lent.size;
  return rows.filter(({ taken: has, lender }) => {
    if (has === 1) return false;
    if (lender !== null && taken.has(lender) && !lent.has(lender)) {
      lent.add(lender);
      return true;
    }
    used += 1;
    return used <= cap;
  });
}

/** The pool when it has no seat for another agent now, and nothing while it has one or has no file yet. */
export function fullPool(file: string, cap: number): { readonly live: number; readonly cap: number } | undefined {
  if (!existsSync(file)) return undefined;
  const db = poolDb(file);
  try {
    // A driver that was killed as it made the pool left a file with nothing in it.
    poolReady(db, file);
    const taken = (db.prepare("SELECT * FROM seat WHERE taken = 1").all() as unknown as readonly Row[]).filter(({ run, round }) => isDriven(run) || (round !== null && roundLives(round)));
    const seats = new Set(taken.map(({ seat }) => seat));
    const live = seats.size - new Set(taken.flatMap(({ lender }) => lender !== null && seats.has(lender) ? [lender] : [])).size;
    return live >= cap ? { live, cap } : undefined;
  } finally {
    db.close();
  }
}

/** What `drive` asks of the pool for one run: which of its agents have a seat now, by the key of their prompts. */
export function seatsOf(pool: Pool): (wanted: Want) => readonly string[] {
  const { dir, roundDir, lender, paceMs } = pool;
  return ({ prompts, queued }) => {
    const file = poolFile();
    makeDir(dirname(file));
    const db = poolDb(file);
    try {
      poolReady(db, file);
      db.exec("BEGIN IMMEDIATE");
      const all = (): Row[] => db.prepare("SELECT * FROM seat ORDER BY since, nth").all() as unknown as Row[];
      const free = db.prepare("DELETE FROM seat WHERE seat = ?");
      const nowMs = Date.now();

      // One that is listed as asked had its seat before, so it goes ahead of those that wait for their first.
      const wants = new Map<string, { readonly key: string; readonly since: number; readonly round: string | null }>();
      for (const { key, id } of prompts) wants.set(seatOf(dir, key), { key, since: 0, round: roundDir(id) });
      for (const { key, sinceMs } of queued) wants.set(seatOf(dir, key), { key, since: sinceMs, round: null });
      for (const { seat, run } of all()) if (run === dir && !wants.has(seat)) free.run(seat);
      const put = db.prepare(`INSERT INTO seat (seat, run, since, taken, round, lender) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (seat) DO UPDATE SET round = excluded.round WHERE round IS NOT excluded.round`);
      // An agent that is found at work has a seat, whether or not there is one.
      for (const [seat, { since, round }] of wants) put.run(seat, dir, since, round !== null && roundLives(round) ? 1 : 0, round, lender ?? null);

      const mine = (rows: readonly Row[]): Row[] => rows.filter(({ run }) => run === dir);
      if (mine(all()).some(({ taken }) => taken === 0)) {
        const { opens, looked } = db.prepare("SELECT opens, looked FROM pool").get() as { opens: number; looked: number };
        const limit = pool.cap();
        let next = mine(served(all(), limit));
        if (next.length === 0 && Math.abs(nowMs - looked) >= LOOK_MS) {
          db.prepare("UPDATE pool SET looked = ?").run(nowMs);
          const driven = new Map<string, boolean>([[dir, true]]);
          for (const { seat, run, taken, round } of all()) {
            if (!driven.has(run)) driven.set(run, isDriven(run));
            if (driven.get(run) !== true && !(taken === 1 && round !== null && roundLives(round))) free.run(seat);
          }
          next = mine(served(all(), limit));
        }
        // A clock that was set back would close the door for as long.
        if (next.length > 0 && (nowMs >= opens || opens > nowMs + paceMs)) {
          const take = db.prepare("UPDATE seat SET taken = 1 WHERE seat = ?");
          for (const { seat } of paceMs > 0 ? next.slice(0, 1) : next) take.run(seat);
          db.prepare("UPDATE pool SET opens = ?").run(nowMs + paceMs);
        }
      }
      const has = mine(all()).flatMap(({ seat, taken }) => taken === 1 ? wants.get(seat)?.key ?? [] : []);
      db.exec("COMMIT");
      return has;
    } finally {
      // What is not committed is undone.
      db.close();
    }
  };
}
