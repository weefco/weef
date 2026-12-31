// All that is kept of one run, in one SQLite file: its document, what it was started with, the commands no driver has carried out
// yet, the notices its owner has had, and which commands its `exec` steps may run. Any process may read it and leave a command;
// only the one with the driver's lock writes the document. SQLite gives a lock back however its process ends.
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import { STORED_VERSION, UnreadableDocument, readRun, unreadableFrom, type Command, type Run } from "@weefco/weef-core";
import { isObject } from "./json.ts";
import { inRun, makeDir } from "./places.ts";
import { Refused } from "./refused.ts";

/** What a run was started with beside its graph. */
export type About = {
  /** The name of the adapter whose harness runs its agents. */
  readonly harness: string;
  /** The home of the harness that its agents use (`Adapter.home`), when whoever started it had set one. */
  readonly home?: string;
  /** The session that started it and hears of it (`sessionNamed`). */
  readonly owner?: string;
  /** While the run is not over, no second one with the same key starts. */
  readonly laneKey?: string;
  /** The name that its launch gave it over the one of its graph, for a later graph of the run. */
  readonly name?: string;
  /** A label for people: it changes nothing about the run. */
  readonly team?: string;
  /** The graph of the library that it runs, and those that its graph includes. */
  readonly from?: string;
  readonly includes?: readonly string[];
  /** The values of the `{run.KEY}` in its graph, its own defaults among them, for a later graph of the run. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** The text that its first agents were given in place of values, for a later graph of the run. */
  readonly seed?: string;
  /** The seat of the agent that started it, which its own agents may use while that one waits. */
  readonly lender?: string;
  /** The run that it was started from, when a program of that run started it. */
  readonly parent?: string;
  /** How many runs deep it is: 1 for one that was not started from a run. */
  readonly depth: number;
  readonly createdAtMs: number;
};

export type Store = {
  readonly about: About;
  /** The stored document as it is now, read when asked; refused when core refuses the document it finds. */
  readonly load: () => Result.Result<Run | undefined, Refused>;
  /** Durable once it returns, with the commands that the run has a receipt of, and not settled any more. */
  readonly save: (run: Run) => void;
  /** Whether the last driver has settled the run: nothing that it started is at work; one killed after saving a run as over or held
   *  has not. */
  readonly isSettled: () => boolean;
  readonly settle: () => void;
  /** Leaves a command for the driver there is, or for the next one. Leaving it twice is harmless. */
  readonly leave: (command: Command) => void;
  /** The commands that wait, in the order they came. */
  readonly waiting: () => readonly Command[];
  readonly isSent: (notice: string) => boolean;
  readonly markSent: (notices: readonly string[]) => void;
  readonly sentCount: () => number;
  /** Keeps a text for the agents of a step, unless `judge` refuses over the run as it stands, giving its number with what `judge` made
   *  of the run; no driver saves in between, so a step not started there gets it with its first prompt. */
  readonly keepText: <T, E>(step: string, text: string, judge: (run: Run | undefined) => Result.Result<T, E>) => Result.Result<{ readonly text: number; readonly judged: T }, E | Refused>;
  /** The texts that a prompt goes out with, in the order they came: all of its step, or only those its conversation has not had, which
   *  count as had from then on; the same prompt gets them again. */
  readonly textsFor: (step: string, prompt: { readonly id: string; readonly key: string }, all: boolean) => readonly string[];
  /** Whether the conversation of a key has had a text. */
  readonly isHad: (text: number, key: string) => boolean;
  readonly markHad: (text: number, key: string) => void;
  /** Keeps a yes to these commands of `exec` steps, by their ids, with what a person was shown. */
  readonly allow: (commands: readonly { readonly id: string }[]) => void;
  readonly isAllowed: (id: string) => boolean;
  /** Another number whenever another process has written since this store was opened. */
  readonly version: () => number;
};

/** Raised by a change that an older build would misread. */
const FORMAT = 2;

const TABLES = `
CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL, settled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS about (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS command (nth INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sent (notice TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS text (nth INTEGER PRIMARY KEY, step TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS had (nth INTEGER NOT NULL, key TEXT NOT NULL, prompt TEXT NOT NULL, PRIMARY KEY (nth, key));
CREATE TABLE IF NOT EXISTS allowed (id TEXT PRIMARY KEY, body TEXT NOT NULL);`;

/** How long a process waits for another one's write, which is a few rows. */
const BUSY_MS = 10_000;

/** Makes the folder of a new run with its store in it. It gets its name last, so all of it is there or no run is. */
export function createStore(dir: string, about: About, run: Run, allowed: readonly { readonly id: string }[]): void {
  const making = `${dir}.new`;
  makeDir(making);
  try {
    const db = new DatabaseSync(inRun(making).store);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
      db.exec(`${TABLES} PRAGMA user_version = ${String(FORMAT)}`);
      db.prepare("INSERT INTO about VALUES (1, ?)").run(JSON.stringify(about));
      db.prepare("INSERT INTO run VALUES (1, ?, 0)").run(JSON.stringify(run));
      for (const one of allowed) db.prepare("INSERT INTO allowed VALUES (?, ?) ON CONFLICT DO NOTHING").run(one.id, JSON.stringify(one));
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    renameSync(making, dir);
  } catch (cause) {
    // Nothing of a run that was not stored is kept, and its folder does not keep its name half made.
    rmSync(making, { recursive: true, force: true });
    throw cause;
  }
}

/** The store of the run in `dir`, open until the scope closes. `readOnly` is enough to look, also in a folder that cannot be written. */
export const openStore = (dir: string, how: { readonly readOnly?: boolean } = {}): Effect.Effect<Store, Refused, Scope.Scope> =>
  Effect.map(Effect.acquireRelease(opened(dir, how.readOnly === true), (db) => Effect.sync(() => { db.close(); })), (db) => storeOver(dir, db));

const whyOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const refusalOf = (dir: string, writer: string, v: unknown): Refused => {
  const said = `the run ${basename(dir)} was written by ${writer}: its document is version ${String(v)}, and this weef reads ${String(STORED_VERSION)}`;
  return writer === "a newer weef" ? new Refused(said, 2, "store_newer") : new Refused(said);
};

/** The refusal of a document another build wrote, or nothing when this build may read it. */
const otherWriter = (dir: string, stored: unknown): Refused | undefined => {
  if (!isObject(stored)) return undefined;
  const writer = unreadableFrom(stored["v"]);
  return writer === undefined ? undefined : refusalOf(dir, writer, stored["v"]);
};

/** A stored document core refuses to read: which run, what of it is wrong, and that the run is kept. */
const unreadableRun = (dir: string, why: string): Refused => new Refused(`the run ${basename(dir)} cannot be read: ${why}. The run is kept`);

/** A stored document as the run it holds, or the refusal of the run it belongs to. Only core's refusal is caught; a fault of core stays a fault. */
const readStored = (dir: string, stored: unknown): Result.Result<Run, Refused> => {
  try {
    return Result.succeed(readRun(stored));
  } catch (cause) {
    if (!(cause instanceof UnreadableDocument)) throw cause;
    return Result.fail(unreadableRun(dir, cause.message));
  }
};

/** Opens the store read first when `readOnly` is asked, then with a write, then as a file that cannot change, which is all a folder that cannot be written allows. It reads the head here, so that a file SQLite cannot read is refused by `opened` and not by a reader. */
function opened(dir: string, readOnly: boolean): Effect.Effect<DatabaseSync, Refused> {
  return Effect.suspend(() => {
    const file = inRun(dir).store;
    if (!existsSync(file)) return Effect.fail(new Refused(`there is no run in ${dir}`));
    const tryOpen = (mode: "read" | "write" | "immutable"): Effect.Effect<DatabaseSync, Refused> => Effect.suspend(() => {
      let db: DatabaseSync | undefined;
      const shut = (): void => { try { db?.close(); } catch { /* it was never open */ } };
      let stored: unknown;
      try {
        const target = mode === "immutable" ? Object.assign(pathToFileURL(file), { search: "?immutable=1" }) : file;
        db = new DatabaseSync(target, { timeout: BUSY_MS, readOnly: mode !== "write" });
        if (mode === "write") db.exec("PRAGMA synchronous = FULL");
        const format = Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
        if (format !== FORMAT) {
          shut();
          const why = format === 0 && statSync(file).size === 0 ? "is empty" : format === 0 ? "has no format of weef" : `is in format ${String(format)}, and this weef reads ${String(FORMAT)}`;
          return Effect.fail(new Refused(`the store ${file} ${why}`));
        }
        // Both the document and what the run was started with are read by `load` and `about`, which must not fail later.
        const document = db.prepare("SELECT document FROM run LIMIT 1").get();
        if (document !== undefined) {
          stored = JSON.parse(String(document["document"]));
          const written = otherWriter(dir, stored);
          if (written !== undefined) {
            shut();
            return Effect.fail(written);
          }
        }
        const about = db.prepare("SELECT body FROM about").get();
        if (about !== undefined) JSON.parse(String(about["body"]));
      } catch (cause) {
        shut();
        return Effect.fail(new Refused(`the store ${file} cannot be read: ${whyOf(cause)}`));
      }
      if (stored !== undefined) {
        const read = readStored(dir, stored);
        if (Result.isFailure(read)) {
          shut();
          return Effect.fail(read.failure);
        }
      }
      return Effect.succeed(db);
    });
    const modes: readonly ("read" | "write" | "immutable")[] = readOnly ? ["read", "write", "immutable"] : ["write"];
    const next = (at: number): Effect.Effect<DatabaseSync, Refused> => {
      const mode = modes[at] as "read" | "write" | "immutable";
      return Effect.catch(tryOpen(mode), (no) => at + 1 < modes.length && /readonly database|unable to open/iu.test(no.message) ? next(at + 1) : Effect.fail(no));
    };
    return next(0);
  });
}

function storeOver(dir: string, db: DatabaseSync): Store {
  const read = db.prepare("SELECT document FROM run");
  const write = db.prepare("UPDATE run SET document = ?, settled = 0");
  const leave = db.prepare("INSERT INTO command (id, body) VALUES (?, ?) ON CONFLICT DO NOTHING");
  const left = db.prepare("SELECT body FROM command ORDER BY nth");
  const taken = db.prepare("DELETE FROM command WHERE id = ?");
  const sent = db.prepare("SELECT 1 FROM sent WHERE notice = ?");
  const mark = db.prepare("INSERT INTO sent VALUES (?) ON CONFLICT DO NOTHING");
  const allow = db.prepare("INSERT INTO allowed VALUES (?, ?) ON CONFLICT DO NOTHING");
  const allowed = db.prepare("SELECT 1 FROM allowed WHERE id = ?");
  const keep = db.prepare("INSERT INTO text (step, body) VALUES (?, ?)");
  const texts = db.prepare("SELECT text.nth, body, prompt FROM text LEFT JOIN had ON had.nth = text.nth AND had.key = ? WHERE step = ? ORDER BY text.nth");
  const had = db.prepare("SELECT 1 FROM had WHERE nth = ? AND key = ?");
  const have = db.prepare("INSERT INTO had VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const version = db.prepare("PRAGMA data_version");
  const waiting = (): readonly Command[] => left.all().map((row) => JSON.parse(String(row["body"])) as Command);
  const load = (): Result.Result<Run | undefined, Refused> => {
    const row = read.get();
    if (row === undefined) return Result.succeed(undefined);
    let stored: unknown;
    try {
      stored = JSON.parse(String(row["document"]));
    } catch (cause) {
      return Result.fail(new Refused(`the store ${inRun(dir).store} cannot be read: ${whyOf(cause)}`));
    }
    const written = otherWriter(dir, stored);
    if (written !== undefined) return Result.fail(written);
    return readStored(dir, stored);
  };
  const atOnce = <T>(writes: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const made = writes();
      db.exec("COMMIT");
      return made;
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch { /* SQLite ended the transaction already, and the first error is the reason */ }
      throw cause;
    }
  };
  return {
    about: JSON.parse(String(db.prepare("SELECT body FROM about").get()?.["body"])) as About,
    load,
    save: (run) => {
      atOnce(() => {
        write.run(JSON.stringify(run));
        for (const { id } of waiting()) if (run.receipts?.[id] !== undefined) taken.run(id);
      });
    },
    isSettled: () => db.prepare("SELECT settled FROM run").get()?.["settled"] === 1,
    settle: () => { db.exec("UPDATE run SET settled = 1"); },
    leave: (command) => { leave.run(command.id, JSON.stringify(command)); },
    waiting,
    isSent: (notice) => sent.get(notice) !== undefined,
    markSent: (notices) => { atOnce(() => { for (const notice of notices) mark.run(notice); }); },
    sentCount: () => Number(db.prepare("SELECT COUNT(*) AS n FROM sent").get()?.["n"]),
    keepText: (step, text, judge) => atOnce(() => {
      const loaded = load();
      if (Result.isFailure(loaded)) return Result.fail(loaded.failure);
      return Result.map(judge(loaded.success), (judged) => ({ text: Number(keep.run(step, text).lastInsertRowid), judged }));
    }),
    textsFor: (step, { id, key }, all) => {
      const its = texts.all(key, step).filter(({ prompt }) => all || prompt === null || prompt === id);
      if (its.length > 0) atOnce(() => { for (const { nth } of its) have.run(Number(nth), key, id); });
      return its.map(({ body }) => String(body));
    },
    isHad: (text, key) => had.get(text, key) !== undefined,
    markHad: (text, key) => { have.run(text, key, "live"); },
    allow: (commands) => { atOnce(() => { for (const one of commands) allow.run(one.id, JSON.stringify(one)); }); },
    isAllowed: (id) => allowed.get(id) !== undefined,
    version: () => Number(version.get()?.["data_version"]),
  };
}

/** What one process at a time does with a run: move it, or tell its owner what is new. */
type Duty = "driver" | "teller";

/** A process that only looks (`isDriven`) has the lock for a moment, and a driver waits that long for it. */
const LOOK_MS = 500;

/** Whether this process has the duty now. If so it keeps it until the scope closes. A lock that cannot be read is a refusal that names its file. */
export const takeDuty = (dir: string, duty: Duty): Effect.Effect<boolean, Refused, Scope.Scope> =>
  Effect.map(Effect.acquireRelease(
    Effect.try({ try: () => lock(dir, duty, duty === "driver" ? LOOK_MS : 0), catch: (cause) => new Refused(`the lock ${lockFile(dir, duty)} cannot be read: ${whyOf(cause)}`) }),
    (db) => Effect.sync(() => { db?.close(); }),
  ), (db) => db !== undefined);

const lockFile = (dir: string, duty: Duty): string => join(dir, `${duty}.sqlite`);

function lock(dir: string, duty: Duty, waitMs: number): DatabaseSync | undefined {
  const db = new DatabaseSync(lockFile(dir, duty), { timeout: waitMs });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && /locked/u.test(cause.message)) return undefined;
    throw cause;
  }
}

/** Whether a process drives the run in `dir` now. A lock that cannot be read holds nothing. */
export function isDriven(dir: string): boolean {
  if (!existsSync(lockFile(dir, "driver"))) return false;
  try {
    const db = new DatabaseSync(lockFile(dir, "driver"), { timeout: 0 });
    try {
      db.exec("BEGIN IMMEDIATE; ROLLBACK");
      return false;
    } finally {
      db.close();
    }
  } catch (cause) {
    return cause instanceof Error && /locked/u.test(cause.message);
  }
}
