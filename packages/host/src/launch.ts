import { randomBytes } from "node:crypto";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { agentLaunchOf, hostEnv, localFiles, open, toGraph, validate, view, type Opening, type Run, want } from "@weefco/weef-core";
import type { Adapter, Judging } from "./adapter.ts";
import { allowedIn } from "./approval.ts";
import { capOf, readConfig } from "./config.ts";
import { RUN_ENV, SEAT_ENV, startDriver } from "./driver.ts";
import { harnessOf, homeNow } from "./harnesses.ts";
import type { Inner } from "./include.ts";
import { isObject, type Json } from "./json.ts";
import { takeLane } from "./lanes.ts";
import { inEntry, whole, type Source } from "./library.ts";
import { inRun, newRunId, runDirOf, runsRoot, weefHome } from "./places.ts";
import { because, Refused } from "./refused.ts";
import { agentOf, HARNESS_PICKS } from "./rounds.ts";
import { runOf } from "./runs.ts";
import { createStore, type About } from "./store.ts";
import { bound, keysOf, paramsOf, valuesIn, type Context } from "./values.ts";

export type Launch = {
  readonly on?: string | undefined;
  /** `<provider>/<model>` of an agent whose step names none. */
  readonly model?: string | undefined;
  readonly name?: string | undefined;
  /** A map of values for the `{run.KEY}` in the graph, or a text for its first agents. */
  readonly values?: Context | undefined;
  readonly concurrency?: number | undefined;
  readonly laneKey?: string | undefined;
  /** A label for people, of 1 to 64 characters. It changes nothing about the run. */
  readonly team?: string | undefined;
  /** The session that is told of the run. */
  readonly owner?: string | undefined;
  /** The ids of the commands that somebody has allowed it. */
  readonly approve?: readonly string[] | undefined;
};

type No = Extract<ReturnType<typeof open>, { readonly refused: unknown }>["refused"];
type Row = No["errors"][number];

export const refusedBy = ({ errorType, error, errors }: No, inner: readonly Inner[] = []): Refused => {
  const rows = JSON.stringify(errors);
  return new Refused([error, ...inner.filter(({ name }) => rows.includes(name)).map(({ says }) => says)].join(". "), 2, errorType, { errors });
};
const wordsOf = ({ node, field, msg }: Pick<Row, "node" | "field" | "msg">): string => `${node === null ? "graph" : `node ${String(node)}`}: ${field}: ${msg}`;

/** A run may be as wide as there are seats: a narrower one would leave out items of a fan-out that does not wait for all. */
export const envOf = ({ door }: Adapter, graph: unknown, home: string | undefined): Effect.Effect<Opening["env"], Refused> => Effect.flatMap(readConfig, (config) => Effect.try({
  try: () => {
    const { profiles = [], models, programs = [], serves: held = {} } = door?.(graph, home) ?? {};
    // Whether this harness can do it for the agent of a step is for `refuse` of its adapter to say.
    const serves = { display_title: true, read_only: true, mode: true, exec: true, profile: profiles, ...held } as const;
    const here = hostEnv(programs);
    const seats = capOf(config);
    const caps = { maxConcurrency: Math.max(here.caps.maxConcurrency, seats), maxItemConcurrency: Math.max(here.caps.maxItemConcurrency, seats) };
    return { ...here, caps, serves, ...(models === undefined || process.env["WEEF_MODEL_TABLE"] ? {} : { models }) };
  },
  catch: (cause) => new Refused(cause instanceof Error ? cause.message : String(cause)),
}));

/** A Mac's usual disk keeps `Step` and `step` as one file, so two steps of those names would share one record. */
export type NameDisk = {
  readonly alike: (dir: string) => boolean;
};

/** The nearest folder there already, whose disk is the one that keeps the names: the home itself is not made for a question. */
const existing = (dir: string): string | undefined => {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(at)) return at;
    if (dirname(at) === at) return undefined;
  }
};

export const diskHere: NameDisk = {
  alike: (dir) => {
    const here = existing(dir);
    if (here === undefined) return false;
    const probe = join(here, `.weef-case-${randomBytes(6).toString("hex")}`);
    writeFileSync(probe, "");
    try {
      return existsSync(join(here, basename(probe).toUpperCase()));
    } finally {
      rmSync(probe, { force: true });
    }
  },
};

function foldedPairs(graph: unknown): readonly (readonly [string, string])[] {
  const nodes = isObject(graph) && Array.isArray(graph["nodes"]) ? graph["nodes"] : [];
  const first = new Map<string, string>();
  const pairs: (readonly [string, string])[] = [];
  for (const node of nodes) {
    const id: unknown = isObject(node) ? node["id"] : undefined;
    if (typeof id !== "string") continue;
    const other = first.get(id.toLowerCase());
    if (other === undefined) first.set(id.toLowerCase(), id);
    else if (other !== id) pairs.push([other, id]);
  }
  return pairs;
}

export const refuseFolded = (graph: unknown, dir: string, disk: NameDisk): Effect.Effect<void, Refused> => {
  const pairs = foldedPairs(graph);
  if (pairs.length === 0 || !disk.alike(dir)) return Effect.void;
  const errors = pairs.flatMap(([a, b]) => [{ node: a, field: "id", msg: `differs only by case from step '${b}', and the disk of the weef home keeps one record file for the two` }]);
  return Effect.fail(refusedBy({
    errorType: "graph_invalid",
    error: `graph invalid: ${pairs.map(([a, b]) => `steps '${a}' and '${b}' differ only by case, and the disk of the weef home keeps one record file for the two`).join("; ")}`,
    errors: errors as unknown as No["errors"],
  }));
};

const onPath = (name: string): boolean => (process.env["PATH"] ?? "").split(":").some((dir) => {
  if (dir === "") return false;
  try {
    const stat = statSync(join(dir, name));
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
});

export const refuseUnserved = (adapter: Adapter, graph: Json, model: Opening["model"]): Effect.Effect<void, Refused> => Effect.suspend(() => {
  const why = toGraph(graph as Parameters<typeof toGraph>[0]).nodes.flatMap((node) => {
    const no = node.type === "agent" ? adapter.refuse(agentOf(node.id, agentLaunchOf(node, { runDir: "/run", workDir: "/run/work/step", goal: "", inputs: "" }, model))) : undefined;
    return no === undefined ? [] : [{ node: node.id, msg: no }];
  });
  return why.length === 0 ? Effect.void
    : Effect.fail(new Refused(`${adapter.name} cannot run this graph: ${why.map(({ node, msg }) => `step '${node}': ${msg}`).join("; ")}`, 2, "harness_cannot", { errors: why }));
});

export const refuseJudged = ({ name, judge }: Adapter, graph: Run["launch"]["graph"], now: Judging): Effect.Effect<void, Refused> => Effect.suspend(() => {
  const why = judge?.(graph, now) ?? [];
  return why.length === 0 ? Effect.void
    : Effect.fail(new Refused(`${name} cannot start this now: ${why.map((one) => `step '${one.step}': ${one.why}`).join("; ")}`, 2, "harness_cannot", { errors: why.map((one) => ({ node: one.step, msg: one.why })) }));
});

const asWritten = (graph: unknown, env: Opening["env"], inner?: readonly Inner[]): Effect.Effect<void, Refused> => Effect.suspend(() => {
  const said = validate(graph, env);
  if (said.ok) return Effect.void;
  const errors = said.errors as No["errors"];
  return Effect.fail(refusedBy({ errorType: "graph_invalid", error: `graph invalid: ${wordsOf(errors[0])}`, errors }, inner));
});

/** Every key of a graph from the library has to get a value: nobody reads its text before it runs. */
const handedOf = ({ graph, from, includes, inner }: Pick<Source, "graph" | "from" | "includes" | "inner">, values: Context | undefined, env: Opening["env"]): Effect.Effect<{ readonly graph: unknown; readonly context: Context | undefined }, Refused> =>
  !isObject(graph) || (from === undefined && includes.length === 0) ? Effect.succeed({ graph, context: values })
    : Effect.andThen(asWritten(graph, env, inner), Effect.suspend(() => Effect.fromResult(bound(graph, values))));

/** What is no graph at all is for the door to say. */
export const sourceIn = (data: unknown): Effect.Effect<Source, Refused> => Effect.suspend(() => {
  const entry = inEntry(data);
  return "broken" in entry ? Effect.succeed<Source>({ graph: data, meta: {}, includes: [], notes: [] }) : Effect.map(whole(entry.graph), ({ graph, names, notes, inner }): Source => ({ graph, meta: entry.meta, includes: names, notes, inner }));
});

const modelOf = (said: string | undefined): Effect.Effect<Opening["model"], Refused> => {
  if (said === undefined) return Effect.succeed(HARNESS_PICKS);
  const slash = said.indexOf("/");
  return slash < 1 || slash === said.length - 1 ? Effect.fail(new Refused(`a model is named <provider>/<model>, and '${said}' is not`))
    : Effect.succeed({ provider: said.slice(0, slash), modelId: said.slice(slash + 1) });
};

/** `absent` says that the program of the harness is not on this machine, and how to get it. */
type Judged = { readonly run: Run; readonly harness: string; readonly home: string | undefined; readonly warnings: readonly string[]; readonly absent?: string };

/** The run a launch would make in `dir`, or its no; it writes nothing and judges the graph even where the harness is not installed. */
export const judged = (source: Source, launch: Launch, dir = join(runsRoot(), "none")): Effect.Effect<Judged, Refused> => Effect.gen(function* () {
  const { adapter } = yield* harnessOf(launch.on);
  const { name, values, concurrency } = launch;
  const home = homeNow(adapter);
  const env = yield* envOf(adapter, source.graph, home);
  const { graph, context } = yield* handedOf(source, values, env);
  yield* refuseFolded(graph, weefHome(), diskHere);
  const { seen: runDir } = inRun(dir);
  const unkept = adapter.unkept?.(runDir);
  const made = open(graph, {
    env, runDir, model: yield* modelOf(launch.model),
    args: { ...(name === undefined ? {} : { name }), ...(concurrency === undefined ? {} : { concurrency }), ...(context === undefined ? {} : { runContext: context as string }) },
  }, { nowMs: Date.now(), draw: Math.random, files: localFiles(runDir), seats: [], ...(unkept === undefined ? {} : { unkept }) });
  if ("refused" in made) return yield* Effect.fail(refusedBy(made.refused, source.inner));
  yield* refuseUnserved(adapter, made.run.launch.graph, made.run.launch.model);
  yield* refuseJudged(adapter, made.run.launch.graph, { home, runDir, starts: () => true, isQuiet: true });
  const params = isObject(source.graph) ? paramsOf(source.graph, undefined) : {};
  const unused = isObject(values) ? Object.keys(values).filter((key) => !Object.hasOwn(params, key)) : [];
  const now = view(made.run);
  const said = want(made.run).result?.error;
  const { program } = adapter;
  const absent = program === undefined || onPath(program.name) ? undefined : `${program.name} is not on the PATH: ${program.install}`;
  return {
    run: made.run, harness: adapter.name, home, ...(absent === undefined ? {} : { absent }),
    warnings: [
      ...(absent === undefined ? [] : [absent]),
      ...source.notes, ...(unused.length === 0 ? [] : [`values: no text of the graph uses ${unused.join(", ")}`]),
      ...made.warnings.map((row) => typeof row === "string" ? row : wordsOf(row)), ...(now.state === "over" ? [`the run is over as soon as it starts: ${now.why}${said === undefined ? "" : `: ${said}`}`] : []),
    ],
  };
});

export const startable = (...asked: Parameters<typeof judged>): ReturnType<typeof judged> => Effect.flatMap(judged(...asked), (one) =>
  one.absent === undefined ? Effect.succeed(one) : Effect.fail(new Refused(one.absent)));

/** An agent, a command or a check of a run may start a run, and anything of that one may start one too, which has to end somewhere. */
const DEEPEST = 3;

const depthNow: Effect.Effect<{ readonly depth: number; readonly parent?: string }, Refused> = Effect.gen(function* () {
  const parent = process.env[RUN_ENV];
  if (!parent) return { depth: 1 };
  const says = Number(process.env["WEEF_MAX_DEPTH"]);
  const most = Number.isInteger(says) && says >= 1 ? says : DEEPEST;
  const no = (why: string): Refused => new Refused(why, 2, "too_deep");
  if (runDirOf(parent) === undefined) return yield* Effect.fail(no(`the run that starts this one is gone, so nobody can say how deep it would be: ${parent}`));
  const depth = (yield* runOf(parent)).status.about.depth + 1;
  if (depth > most) return yield* Effect.fail(no(`this run would be ${String(depth)} runs deep, started from ${parent}, and ${String(most)} is the most. Do the work in the run there is`));
  return { depth, parent };
});

/** `taken` is the run that has the lane, when that one is not over: then nothing was started. */
type Started = { readonly id: string; readonly harness: string; readonly warnings: readonly string[] } | { readonly taken: string };

export const started = (source: Source, launch: Launch): Effect.Effect<Started, Refused> => Effect.gen(function* () {
  const { laneKey, owner, values, team } = launch;
  if (laneKey !== undefined && (laneKey.trim() === "" || laneKey.length > 128)) return yield* Effect.fail(new Refused("lane_key must be a non-empty text of at most 128 characters"));
  if (team !== undefined && (team.trim() === "" || team.length > 64)) return yield* Effect.fail(new Refused("team must be a non-empty text of at most 64 characters"));
  const { depth, parent } = yield* depthNow;
  const nowMs = Date.now();
  const id = newRunId(launch.name ?? (isObject(source.graph) && typeof source.graph["name"] === "string" ? source.graph["name"] : "run"), nowMs);
  const dir = join(runsRoot(), id);
  const { run, harness, home, warnings } = yield* startable(source, launch, dir);
  const allowed = yield* Effect.fromResult(allowedIn(run.launch.graph, launch.approve));
  const lender = process.env[SEAT_ENV];
  const known = isObject(source.graph) ? valuesIn(source.graph, values) : {};
  const about: About = {
    harness, depth, createdAtMs: nowMs, ...(parent === undefined ? {} : { parent }), ...(home === undefined ? {} : { home }), ...(owner === undefined ? {} : { owner }), ...(laneKey === undefined ? {} : { laneKey }), ...(launch.name === undefined ? {} : { name: launch.name }), ...(team === undefined ? {} : { team }), ...(lender ? { lender } : {}),
    ...(source.from === undefined ? {} : { from: source.from }), ...(source.includes.length === 0 ? {} : { includes: source.includes }), ...(Object.keys(known).length === 0 ? {} : { values: known }), ...(typeof values === "string" ? { seed: values } : {}),
  };
  const store = Effect.try({
    try: () => { createStore(dir, about, run, allowed); },
    catch: (why) => new Refused(`the store of the run in ${dir} was not written, and nothing of it is kept: ${because(why)}`, 2, "home_unwritable"),
  });
  let freed = "";
  let freedRun = "";
  const overOrGone = (held: string): Effect.Effect<boolean, Refused> => Effect.suspend(() => {
    if (runDirOf(held) === undefined) return Effect.succeed(true);
    return Effect.map(Effect.result(runOf(held)), (one) => {
      if (Result.isFailure(one)) {
        // A run that this weef cannot read holds no lane, and whoever starts is told why a new one was made.
        freed = one.failure.message;
        freedRun = held;
        return true;
      }
      return one.success.status.state === "over";
    });
  });
  const taken = laneKey === undefined ? yield* Effect.as(store, undefined) : yield* takeLane(laneKey, id, store, overOrGone);
  if (taken !== undefined) return { taken };
  yield* startDriver(id);
  return { id, harness, warnings: freed === "" ? warnings : [...warnings, `the run ${freedRun} of the lane ${laneKey ?? ""} holds it no longer, and this one was started: ${freed}`] };
});

type AmendTold = {
  readonly name?: string | undefined;
  readonly concurrency?: number | undefined;
  /** The graph is a whole one, and not a patch of the run's own, which has in it what the launch added. */
  readonly whole?: boolean | undefined;
};

type AmendArgs = { readonly name?: string; readonly concurrency?: number; readonly itemConcurrency?: number; readonly runContext?: string | Record<string, never> };

/** Whether a graph has the text of a launch in it already, as one has that was saved from its run: core puts it at the end of a context. */
const holds = (graph: Readonly<Record<string, unknown>>, seed: string): boolean =>
  Array.isArray(graph["nodes"]) && graph["nodes"].some((node) => isObject(node) && typeof node["context"] === "string" && `\n\n${node["context"]}`.endsWith(`\n\n${seed}`));

/** Another graph for a run, as `amendment` of core takes it: with the values, name and width the run was started with where the
 * call and the new graph say none. */
export const amending = ({ from, name, values, seed }: About, was: Json, data: unknown, env: Opening["env"], told: AmendTold = {}): Effect.Effect<{ readonly graph: unknown; readonly args: AmendArgs; readonly inner?: readonly Inner[] | undefined }, Refused> => Effect.gen(function* () {
  const source = yield* sourceIn(data);
  if (!isObject(source.graph)) return { graph: source.graph, args: {} };
  const { graph: next } = source;
  const strange = keysOf(next).filter((key) => (values === undefined || !Object.hasOwn(values, key)) && !keysOf(was).includes(key));
  if (strange.length > 0 && !("run_context" in next) && !("params" in next)) {
    return yield* Effect.fail(new Refused(`the graph uses {run.${strange.join("}, {run.")}}, and the run was started without a value for that: write the value into the graph`, 2, "amend_value_missing"));
  }
  const old = told.whole === true && isObject(was) ? was : {};
  const { graph, context } = yield* handedOf({ ...source, ...(from === undefined ? {} : { from }) }, told.whole !== true || seed === undefined || holds(next, seed) ? values : seed, env);
  const widthOf = (key: "concurrency" | "item_concurrency"): number | undefined => Object.hasOwn(next, key) || typeof old[key] !== "number" ? undefined : old[key];
  // Without a name from the launch, the run is called what its graph is.
  const keptName = told.name ?? (name !== undefined && typeof old["name"] === "string" ? old["name"] : undefined);
  const keptWidth = told.concurrency ?? widthOf("concurrency");
  const keptItems = widthOf("item_concurrency");
  const args: AmendArgs = {
    ...(keptName === undefined ? {} : { name: keptName }),
    ...(keptWidth === undefined ? {} : { concurrency: keptWidth }),
    ...(keptItems === undefined ? {} : { itemConcurrency: keptItems }),
    ...(context === undefined ? {} : { runContext: context as string | Record<string, never> }),
  };
  return { graph, args, inner: source.inner };
});
