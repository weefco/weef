// `life.ts <plan.json> <journal>`: one life of a driver under the adapter kit, killed with a SIGKILL where the plan says.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { answer, drive, hostEnv, localFiles, open, type Run } from "@weefco/weef-core";
import { dies, type ChildRow, type KitRun, type Snapshot } from "@weefco/weef-core/adapter-kit";
import { harnessFor } from "../../src/driver.ts";
import { inRun, runDirOf, runsRoot } from "../../src/places.ts";
import { roundLives } from "../../src/rounds.ts";
import { createStore, openStore } from "../../src/store.ts";

export type Plan = Pick<KitRun, "graph" | "answers" | "death">;

const [plan = "", journal = ""] = process.argv.slice(2);
const { graph, answers, death } = JSON.parse(readFileSync(plan, "utf8")) as Plan;
const ID = "kit";
const dir = join(runsRoot(), ID);

/** The agents by the host's own books: one row for each key, as its last round is. */
function rows(): readonly ChildRow[] {
  const { rounds } = inRun(dir);
  const all = (existsSync(rounds) ? readdirSync(rounds) : []).filter((name) => existsSync(join(rounds, name, "prompt.json")))
    .map((name) => ({ at: join(rounds, name), ...JSON.parse(readFileSync(join(rounds, name, "prompt.json"), "utf8")) as { readonly key: string; readonly nth: number } })).sort((a, b) => a.nth - b.nth);
  const last = new Map(all.map(({ key, at }) => [key, at]));
  return [...last].map(([key, at]) => ({ key, state: existsSync(join(at, "exit")) ? "ended" : roundLives(at) ? "running" : "killed" }));
}

await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  if (runDirOf(ID) === undefined) {
    const { seen } = inRun(dir);
    const made = open(graph, { env: hostEnv(), runDir: seen, model: { provider: "harness", modelId: "default" } }, { nowMs: Date.now(), draw: Math.random, files: localFiles(seen), seats: [] });
    if ("refused" in made) throw new Error(made.refused.error);
    createStore(dir, { harness: "standin", depth: 1, createdAtMs: Date.now() }, made.run, []);
  }
  const store = yield* openStore(dir);
  const harness = yield* harnessFor(ID, dir, store);
  const load = (): Run | undefined => {
    const read = store.load();
    if (Result.isFailure(read)) throw read.failure;
    return read.success;
  };
  const look = (): void => {
    const run = load();
    if (run !== undefined) appendFileSync(journal, `${JSON.stringify({ atMs: Date.now(), checkpoint: run.wave, children: rows() } satisfies Snapshot)}\n`);
  };
  const save = (run: Run): void => {
    const dying = dies(death, load()?.wave, run.wave);
    for (const side of ["before", "after"] as const) {
      if (side === "after") store.save(run);
      look();
      if (dying && death?.side === side) process.kill(process.pid, "SIGKILL");
    }
  };
  for (;;) {
    const { result, gates } = yield* Effect.promise(() => drive({ ...harness, save }, () => { throw new Error("there is no run"); }));
    if (result !== undefined) {
      look();
      process.stdout.write(JSON.stringify({ outcome: result, endedAtMs: Date.now() }));
      return;
    }
    for (const { id } of gates) {
      const told = answer(load() as Run, id, answers?.[id] ?? "");
      if ("refused" in told) throw new Error(`${id}: ${told.refused}`);
      store.save(told.run);
    }
  }
})));
