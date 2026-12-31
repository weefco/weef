// The runs of this machine, for a program that looks at them every few seconds. It only reads. A run at work keeps its store open here,
// because only an open store can say that nothing has changed; one at rest is known by its file.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import type { Prompt } from "@weefco/weef-core";
import { inRun, runDirOf, runIds } from "./places.ts";
import { keptIn, type Kept } from "./runs.ts";
import { isDriven, openStore, type Store } from "./store.ts";

export { sessionOf } from "./harnesses.ts";
export { runsRoot } from "./places.ts";
export type { Kept, Status } from "./runs.ts";

/** One prompt that was sent to an agent, and the files that its program writes. */
export type Round = Pick<Prompt, "id" | "key" | "launch"> & {
  /** Its place in the order in which the prompts of the run were sent. */
  readonly nth: number;
  readonly sentAtMs: number;
  /** What `said` and `complained` hold is whole. */
  readonly isOver: boolean;
  readonly asked: string;
  readonly said: string;
  readonly complained: string;
};

export type Look = {
  /** The same for as long as `read` gives the same. */
  readonly mark: string;
  /** It throws when the store is broken or of another weef. */
  readonly read: () => Kept & {
    /** How many notices its owner has had. */
    readonly told: number;
  };
};

export type Watch = {
  /** Every run, the newest first. */
  readonly ids: () => readonly string[];
  /** Nothing when there is no such run. */
  readonly look: (id: string) => Look | undefined;
  /** Every prompt of a run, the first one first. */
  readonly rounds: (id: string) => readonly Round[];
};

type Open = { readonly store: Store; readonly scope: Scope.Closeable; readonly nth: number; mark: string; read: ReturnType<Look["read"]> };

export function watchRuns(): Watch {
  const open = new Map<string, Open>();
  const sent = new Map<string, Omit<Round, "isOver">>();
  let opened = 0;

  const letGo = (id: string): void => {
    const one = open.get(id);
    open.delete(id);
    if (one !== undefined) Effect.runSync(Scope.close(one.scope, Exit.void));
  };

  const readOf = (store: Store, id: string, driven: boolean): ReturnType<Look["read"]> => {
    const kept = keptIn(store, id, driven);
    if (Result.isFailure(kept)) throw kept.failure;
    if (kept.success === undefined) throw new Error(`there is no run in the store of ${id}`);
    return { ...kept.success, told: store.sentCount() };
  };

  /** It stays open unless its run is at rest. */
  const readNow = (id: string, dir: string): Open => {
    let one = open.get(id);
    const [driven, version] = [isDriven(dir), one?.store.version()];
    if (one !== undefined && one.mark === `${String(one.nth)}:${String(version)}:${String(driven)}`) return one;
    const scope = one?.scope ?? Effect.runSync(Scope.make());
    try {
      const store = one?.store ?? Effect.runSync(Scope.provide(openStore(dir), scope));
      const nth = one?.nth ?? (opened += 1);
      const now = store.version();
      one = { store, scope, nth, mark: `${String(nth)}:${String(now)}:${String(driven)}`, read: readOf(store, id, driven) };
      open.set(id, one);
    } catch (cause) {
      open.delete(id);
      Effect.runSync(Scope.close(scope, Exit.void));
      throw cause;
    }
    if (one.read.status.state === "over") letGo(id);
    return one;
  };

  /** Nothing for a store that is not at rest: SQLite keeps a log beside it for as long as a process has it open. */
  const restOf = (dir: string): string | undefined => {
    const [main, log] = [inRun(dir).store, `${inRun(dir).store}-wal`].map((file) => statSync(file, { throwIfNoEntry: false }));
    return main === undefined || (log?.size ?? 0) > 0 ? undefined : `${String(main.size)}@${String(main.mtimeMs)}`;
  };

  return {
    ids: () => Result.getOrElse(runIds(), () => [] as readonly string[]),
    look: (id) => {
      const dir = runDirOf(id);
      if (dir === undefined) {
        letGo(id);
        return undefined;
      }
      // One that is held may lose its driver, or get one, and its file stays the same.
      const rest = open.has(id) ? undefined : restOf(dir);
      if (rest !== undefined) return { mark: `${rest}:${String(isDriven(dir))}`, read: () => readNow(id, dir).read };
      const one = readNow(id, dir);
      return { mark: one.mark, read: () => one.read };
    },
    rounds: (id) => {
      const dir = runDirOf(id);
      if (dir === undefined) return [];
      const root = inRun(dir).rounds;
      return (existsSync(root) ? readdirSync(root) : []).flatMap((name) => {
        const at = join(root, name);
        const file = join(at, "prompt.json");
        let one = sent.get(at);
        if (one === undefined) {
          const sentAtMs = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
          if (sentAtMs === undefined) return [];
          const { id: prompt, key, nth, launch } = JSON.parse(readFileSync(file, "utf8")) as Prompt & { readonly nth: number };
          one = { id: prompt, key, nth, launch, sentAtMs, asked: join(at, "prompt.txt"), said: join(at, "stdout"), complained: join(at, "stderr") };
          sent.set(at, one);
        }
        return [{ ...one, isOver: existsSync(join(at, "exit")) }];
      }).sort((one, other) => one.nth - other.nth);
    },
  };
}
