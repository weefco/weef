import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import { amendment, staleRevision, type Receipt } from "@weefco/weef-core";
import { allowedIn, NEEDED, type Yes } from "./approval.ts";
import { readConfig } from "./config.ts";
import { dispatch } from "./dispatch.ts";
import { keeper, RUN_ENV, startDriver, tellRun } from "./driver.ts";
import { harnessOf, installedHarnesses } from "./harnesses.ts";
import { leftNotes, STILL } from "./left.ts";
import { inRun, weefHome } from "./places.ts";
import { runOf as runOfLane } from "./lanes.ts";
import { amending, diskHere, envOf, judged, startable, refusedBy, refuseFolded, refuseJudged, refuseUnserved, started, sourceIn, type Launch } from "./launch.ts";
import { cardOf, everySaved, inEntry, keep, nameOf, savedGraph, tagsOf, turnLimitWarning, whole, type Source } from "./library.ts";
import { hasRead, unheard } from "./news.ts";
import { graphOf, patched } from "./patch.ts";
import { Refused } from "./refused.ts";
import type { Request } from "./request.ts";
import { brief, detailed, dirOf, lineOf, newestRuns, runOf, wordOf, type Kept, type Status } from "./runs.ts";
import { steerStep } from "./steer.ts";
import { isDriven, openStore } from "./store.ts";
import { paramsOf, type Param } from "./values.ts";
import { isObject, type Json } from "./json.ts";

export type Caller = {
  /** The session that asks. It owns what it starts, and what it is shown is no news to it any more. */
  readonly owner: string | undefined;
  /** The commands that a person has allowed. */
  readonly approve: Yes | undefined;
};

/** `code` is what the command exits with: 0 it did what it says, 1 the run ended badly, 3 the run did not take it. */
export type Reply = { readonly said: unknown; readonly code: 0 | 1 | 3 };

const fine = (said: unknown): Reply => ({ said, code: 0 });
const no = (message: string): Effect.Effect<never, Refused> => Effect.fail(new Refused(message));
const LOOK = "100 millis";

/** So many runs `list` shows when nobody says how many. */
const LISTED = 50;

const JUDGES: readonly Request["action"][] = ["run", "validate", "amend", "diff"];
/** The commands that take a revision: the one the sender saw. */
const REVISIONED: readonly Request["action"][] = ["amend", "release", "steer", "kill", "retry"];
/** A command sent for another revision is refused here, before an approval, a queue row or a driver; the driver repeats it when the run moved in the same instant. */
const staleBefore = (sent: number, at: number): Reply | undefined => sent === at ? undefined : { said: staleRevision(at, sent), code: 3 };

export const perform = (request: Request, caller: Caller): Effect.Effect<Reply, Refused> => {
  if (request.dry_run === true && !JUDGES.includes(request.action)) return no(`${request.action} has no dry run`);
  const sent = request.revision;
  if (sent !== undefined && !REVISIONED.includes(request.action)) return no(`${request.action} takes no revision`);
  if (sent === undefined) return performed(request, caller);
  return Effect.flatMap(pinned(request), (its) => Effect.flatMap(Effect.flatMap(idOf(its), runOf), ({ status: { revision } }) => {
    const refused = staleBefore(sent, revision);
    return refused === undefined ? performed(its, caller) : Effect.succeed(refused);
  }));
};

/** A command with a revision, naming the run that its lane has now: it stays with that run, however long a person is asked in between. */
export const pinned = (request: Request): Effect.Effect<Request, Refused> =>
  request.revision === undefined || !REVISIONED.includes(request.action) ? Effect.succeed(request) : Effect.map(idOf(request), (run) => ({ ...request, run }));

const performed = (request: Request, caller: Caller): Effect.Effect<Reply, Refused> => {
  switch (request.action) {
    case "run": return run(request, caller);
    case "dispatch": return dispatched(request, caller);
    case "validate": return Effect.map(checked(request), fine);
    case "status": return Effect.flatMap(idOf(request), (id) => shown(id, request, caller));
    case "wait": return waited(request, caller);
    case "list": return Effect.map(newestRuns(request.limit ?? LISTED, lineOf), ({ rows, more }) => fine({ runs: rows, more }));
    case "release": {
      const { gate, answer } = request;
      if (gate === undefined || answer === undefined) return no("release needs a gate and an answer");
      return told(request, { do: "answer", gate, value: answer, ...revisionOf(request) });
    }
    case "retry": return retried(request);
    case "kill": return request.step === undefined ? no("kill needs a step") : told(request, { do: "kill", step: request.step, ...revisionOf(request) });
    case "stop": return told(request, { do: "stop" });
    case "steer": {
      const { step, text } = request;
      if (step === undefined || text === undefined) return no("steer needs a step and a text");
      return Effect.flatMap(idOf(request), (id) => Effect.flatMap(Effect.result(steerStep(id, step, text, request.revision)), (done) =>
        Result.isSuccess(done) ? Effect.succeed(fine(done.success))
          : done.failure.type === "stale_revision" ? Effect.succeed({ said: { refused: "stale_revision", why: done.failure.message, revision: Number(done.failure.more["revision"]) }, code: 3 } as Reply)
            : Effect.fail(done.failure)));
    }
    case "amend":
    case "diff": return amended(request, caller);
    case "save": return saved(request);
    case "library": return library(request);
    case "harnesses": return harnesses();
    default: {
      const _exhaustive: never = request.action;
      return _exhaustive;
    }
  }
};

const idOf = ({ run, lane_key: lane }: Request): Effect.Effect<string, Refused> => Effect.gen(function* () {
  if (run !== undefined) return run;
  if (lane === undefined) return yield* no("name a run by its id, or by the lane_key it was started with");
  const held = yield* runOfLane(lane);
  if (held !== undefined) return held;
  return yield* Effect.fail(new Refused(`no run was started in the lane '${lane}'`, 2, "lane_unused"));
});

const sourceOf = ({ graph, from }: Request): Effect.Effect<Source, Refused> => {
  if ((graph === undefined) === (from === undefined)) return no("name one graph: a graph itself, or `from` with the name of a saved one");
  return from === undefined ? sourceIn(graph) : savedGraph(from);
};

const launchOf = ({ on, model, name, values, concurrency, lane_key: laneKey, team }: Request, { owner, approve }: Caller): Launch => ({ on, model, name, values, concurrency, laneKey, team, owner, approve });

const dispatched = (request: Request, caller: Caller): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const source = yield* sourceOf(request);
  if (request.values !== undefined || request.lane_key !== undefined) {
    return yield* no("dispatch takes values_template and lane_key_template: each item has values and a lane of its own");
  }
  const { owner, approve } = caller;
  const { on, model, name, concurrency, team } = request;
  const said = yield* dispatch(source, { on, model, name, concurrency, team, owner, approve }, {
    items: request.items, valuesTemplate: request.values_template, laneKeyTemplate: request.lane_key_template,
  });
  return { said, code: said.refused === 0 ? 0 : 3 };
});

const run = (request: Request, caller: Caller): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const source = yield* sourceOf(request);
  const launch = launchOf(request, caller);
  if (request.dry_run === true) {
    const { run: would, harness, warnings } = yield* startable(source, launch);
    // A command that nobody has allowed is no refusal here: a dry run asks nobody, and only names what a run would want.
    const allowed = allowedIn(would.launch.graph, launch.approve);
    if (Result.isFailure(allowed) && allowed.failure.type !== NEEDED) return yield* Effect.fail(allowed.failure);
    return fine({ ok: true, dryRun: true, on: harness, warnings, ...(Result.isFailure(allowed) ? { needs: allowed.failure.more["commands"] } : {}) });
  }
  const made = yield* started(source, launch);
  if ("taken" in made) return fine({ run: made.taken, existing: true, status: wordOf((yield* runOf(made.taken)).status) });
  return fine({ run: made.id, on: made.harness, ...(made.warnings.length === 0 ? {} : { warnings: made.warnings }) });
});

/** One that is not given stands for itself here; with several harnesses and none preferred, each judges the graph, one that takes
 * it is enough, and the first refusal stands when none takes it. */
const checked = (request: Request) => Effect.gen(function* () {
  const source = yield* sourceOf(request);
  const params = isObject(source.graph) ? paramsOf(source.graph, source.meta["params"]) : {};
  const open = opensOf(params, isObject(source.graph) ? source.graph : {});
  const { values } = request;
  const guesses = values === undefined && Object.keys(open).length > 0 ? open : undefined;
  const { harnesses, on } = yield* readConfig;
  const names = Object.keys(harnesses).length > 0 ? Object.keys(harnesses) : yield* installedHarnesses;
  if (request.on === undefined && on === undefined && names.length > 1) {
    const tried = yield* Effect.forEach(names, (name) => Effect.result(judged(source, { on: name, model: request.model, concurrency: request.concurrency, values, guesses })));
    const taken = tried.flatMap((one, at) => Result.isSuccess(one) ? [{ name: names[at] ?? "", ...one.success }] : []);
    const here = taken.filter(({ absent }) => absent === undefined);
    const refused = tried.flatMap((one, at) => Result.isFailure(one) ? [{ name: names[at] ?? "", no: one.failure }] : []);
    if (taken.length === 0) {
      const first = refused[0];
      if (first !== undefined) return yield* Effect.fail(new Refused(`on ${first.name}: ${first.no.message}`, first.no.code, first.no.type, first.no.more));
    }
    return { ok: true, ...(Object.keys(params).length === 0 ? {} : { params }),
      warnings: [
        ...((here[0] ?? taken[0])?.warnings ?? []),
        ...(here.length === 0 ? [] : taken).flatMap(({ name, absent }) => absent === undefined ? [] : [`${name}: ${absent}`]),
        ...refused.map(({ name, no }) => `${name}: ${no.message}`),
        `no harness is preferred here: give --on one of ${(here.length > 0 ? here : taken).map(({ name }) => name).join(", ")}`,
      ] };
  }
  const { harness, warnings } = yield* judged(source, { on: request.on, model: request.model, concurrency: request.concurrency, values, guesses });
  return { ok: true, on: harness, ...(Object.keys(params).length === 0 ? {} : { params }), warnings };
});

const shown = (id: string, { detail }: Request, { owner }: Caller, codeOf: (status: Status) => Reply["code"] = () => 0): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const dir = yield* dirOf(id);
  const { status, document } = yield* runOf(id);
  yield* hasRead(owner, dir, status.view.notices);
  return { said: detail === true ? detailed(status, dir, document) : brief(status, dir, document), code: codeOf(status) };
});

/** Until a run is over or asks something: for its owner also a failed step he has not heard of, and a run that no process drives is
 * taken up. */
const waited = (request: Request, caller: Caller): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const id = yield* idOf(request);
  const dir = yield* dirOf(id);
  const keep = keeper(id, dir);
  const look = Effect.gen(function* () {
    const { status, document } = yield* runOf(id);
    if (status.state === "interrupted") return yield* Effect.as(keep(document), false);
    if (status.state === "over") return true;
    // Its driver is about to answer a question whose time is up. One that it cannot answer goes on asking when it has left.
    const isUp = status.driven && status.view.steps.some((step) => step.state === "asking" && step.dueAtMs !== undefined && step.dueAtMs <= Date.now());
    if (wordOf(status) === "held" && !isUp) return true;
    return (yield* unheard(caller.owner, dir, status.view.notices)).some(({ kind }) => kind === "failure");
  });
  const settled = Effect.repeat(look, { until: (is) => is, schedule: Schedule.spaced(LOOK) });
  // A time in milliseconds: the text form of a duration refuses a fraction that rounds to no nanosecond, such as `1e-9 seconds`.
  yield* request.timeout_s === undefined ? settled : Effect.timeoutOption(settled, request.timeout_s * 1000);
  return yield* shown(id, request, caller, ({ state, view }) => state !== "over" || view.state !== "over" || view.verdict === "done" || view.verdict === "partial" ? 0 : 1);
});

const receiptOf = (receipt: Receipt): Reply => ({ said: receipt, code: "refused" in receipt ? 3 : 0 });
/** The receipt with what the run's rounds still name: `still being ended` while empty, else the reason it could not. */
const withLeft = (id: string, receipt: Receipt): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  if ("refused" in receipt) return receiptOf(receipt);
  const dir = yield* dirOf(id);
  // A driver that dies meanwhile leaves the rest to the next one.
  const look = Effect.sync(() => leftNotes(dir)).pipe(
    Effect.tap((all) => all.some(({ why }) => why === STILL) && !isDriven(dir) ? Effect.ignore(startDriver(id)) : Effect.void));
  yield* Effect.repeat(look, { until: (all) => !all.some(({ why }) => why === STILL), schedule: Schedule.spaced(LOOK) }).pipe(Effect.timeoutOption("10 seconds"));
  const left = yield* look;
  return { said: { ...receipt, ...(left.length === 0 ? {} : { atWork: left }) }, code: 0 as const };
});
const revisionOf = ({ revision }: Request): { readonly revision?: number } => revision === undefined ? {} : { revision };
/** An agent works for one run: it may not stop, kill, amend, retry or release that run, nor one above it in the chain of runs that started it. */
const ownRun = (id: string, doing: string): Effect.Effect<void, Refused> => Effect.gen(function* () {
  const own = process.env[RUN_ENV];
  if (own === undefined || own === "") return;
  let at: string | undefined = own;
  while (at !== undefined) {
    if (at === id) return yield* Effect.fail(new Refused(`an agent of the run in ${own} may not ${doing} the run in ${id}: it may do that only to a run that it started itself`, 2, "own_run"));
    const found: Option.Option<Kept> = yield* Effect.option(runOf(at));
    at = found._tag === "Some" ? found.value.status.about.parent : undefined;
  }
});
const told = (request: Request, telling: Parameters<typeof tellRun>[1]): Effect.Effect<Reply, Refused> => Effect.flatMap(idOf(request), (id) => Effect.gen(function* () {
  if (telling.do === "stop") yield* ownRun(id, "stop");
  if (telling.do === "kill") yield* ownRun(id, "kill a step of");
  if (telling.do === "answer") yield* ownRun(id, "release");
  const receipt = yield* tellRun(id, telling);
  if (telling.do === "stop" || telling.do === "kill") return yield* withLeft(id, receipt);
  return receiptOf(receipt);
}));

/** Nothing starts again while other steps are at work, so only then does the harness say what speaks against it. */
const retried = (request: Request): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const id = yield* idOf(request);
  yield* ownRun(id, "retry");
  const { document, status: { about: { harness, home }, driven, view } } = yield* runOf(id);
  const { adapter } = yield* harnessOf(harness);
  const failed = view.steps.filter(({ state }) => state === "failed").map((step): string => step.id);
  if (!driven) yield* refuseJudged(adapter, document.launch.graph, { home, runDir: inRun(yield* dirOf(id)).seen, starts: (step) => failed.includes(step), isQuiet: true });
  return receiptOf(yield* tellRun(id, { do: "retry", ...(request.whole === true ? { whole: true } : {}), ...revisionOf(request) }));
});

const amended = (request: Request, { approve }: Caller): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const id = yield* idOf(request);
  const { graph, patch, accept = [] } = request;
  if ((graph === undefined) === (patch === undefined)) return yield* no("give a whole graph, or a patch with the fields that change");
  if (request.action === "amend") yield* ownRun(id, "amend");
  const { document, status: { about, driven } } = yield* runOf(id);
  const { adapter } = yield* harnessOf(about.harness);
  const data = graph ?? (yield* Effect.fromResult(patched(document, patch)));
  const env = yield* envOf(adapter, data, about.home);
  const next = yield* amending(about, document.launch.graph, data, env, {
    ...(graph === undefined ? {} : { whole: true }),
    ...(request.name === undefined ? {} : { name: request.name }),
    ...(request.concurrency === undefined ? {} : { concurrency: request.concurrency }),
  });
  const door = amendment(document, next.graph, { env, args: next.args });
  if ("refused" in door) return yield* Effect.fail(refusedBy(door.refused, next.inner));
  const { launch, ...would } = door;
  yield* refuseUnserved(adapter, launch.graph, document.launch.model);
  yield* refuseFolded(launch.graph, weefHome(), diskHere);
  const again = would.again.map(String);
  const steps = document.launch.graph["nodes"];
  const before = new Set((Array.isArray(steps) ? steps : []).flatMap((node) => isObject(node) ? [String(node["id"])] : []));
  // A step that the run does not have yet will begin as one that starts now does. A diff only says what would be.
  const starts = (step: string): boolean => again.includes(step) || (request.action === "amend" && !before.has(step));
  yield* refuseJudged(adapter, launch.graph, { home: about.home, runDir: inRun(yield* dirOf(id)).seen, starts, isQuiet: !driven });
  if (request.action === "diff" || request.dry_run === true) return fine(would);
  const accepted = accept.includes("*") ? would.discarded : accept;
  // An amendment that the run will not take asks nobody for anything.
  const allowed = !would.discarded.every((step) => accepted.includes(step)) ? [] : yield* Effect.scoped(Effect.gen(function* () {
    const store = yield* openStore(yield* dirOf(id));
    return yield* Effect.fromResult(allowedIn(launch.graph, approve, (command) => store.variablesFor(command) !== undefined));
  }));
  return yield* withLeft(id, yield* tellRun(id, { do: "amend", launch, accept: accepted, ...revisionOf(request) }, allowed));
});

/** A graph is judged with those that it includes and saved without them, so that it follows them when they change. */
const saved = (request: Request): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const { name: called, graph: given, description, tags, params, by, source: origin, on, model, run: id } = request;
  if (called === undefined || (given === undefined && id === undefined)) return yield* no("save needs a name and a graph, or a name and a run");
  if (given !== undefined && id !== undefined) return yield* no("save takes a graph or a run, and not both");
  const name = yield* Effect.fromResult(nameOf(called));
  const from = id === undefined ? undefined : yield* runOf(id);
  if (from !== undefined && from.status.about.includes !== undefined) {
    return yield* no(`the graph of this run has the steps of ${from.status.about.includes.join(", ")} in it, and saved like that it would not follow them: save the graph file that includes them`);
  }
  const entry = inEntry(from === undefined ? given : graphOf(from.document));
  if ("broken" in entry) return yield* no(`that is no graph: ${entry.broken}`);
  const { graph: all, names, notes, inner } = yield* whole(entry.graph, name);
  const source: Source = { graph: all, meta: entry.meta, from: name, includes: names, notes, inner };
  const declared = paramsOf(all, params ?? entry.meta["params"]);
  const values = opensOf(declared, all);
  const here = yield* Effect.result(judged(source, { on, model, guesses: Object.keys(values).length === 0 ? undefined : values }));
  // A graph that is no valid graph is refused; one that this machine would not launch is kept, with what the door said.
  if (Result.isFailure(here) && (here.failure.type === "graph_invalid" || here.failure.type === "graph_unreadable")) return yield* Effect.fail(here.failure);
  const unused = Object.keys(params ?? {}).filter((key) => !Object.hasOwn(declared, key));
  const alone = from?.status.about.values;
  // In the graph of a run every step has a limit, most of them from its shape.
  const limits = from === undefined ? turnLimitWarning(entry.graph) : undefined;
  const warnings = [
    ...(Result.isFailure(here) ? [`a launch of it is refused here: ${here.failure.message}`] : here.success.warnings),
    ...(unused.length === 0 ? [] : [`params: no text of the graph uses ${unused.join(", ")}`]),
    ...(alone === undefined ? [] : [`the graph has the values of that run in it: ${Object.keys(alone).join(", ")}`]),
    ...(limits === undefined ? [] : [limits]),
  ];
  yield* keep(name, entry, { description, tags: tags === undefined ? undefined : yield* Effect.fromResult(tagsOf(tags.join(","))), params, owner: by, source: origin });
  return fine({ saved: name, nodes: (entry.graph["nodes"] as readonly unknown[]).length, ...(warnings.length === 0 ? {} : { warnings }) });
});

/** The values a launch must give a graph: a required one stands for itself, or for a `tune` domain value that keeps a node alive. */
const opensOf = (params: Readonly<Record<string, Param>>, graph: Json): Json => {
  const open: Record<string, unknown> = {};
  for (const key of Object.keys(params)) if (params[key]?.required) open[key] = params[key]?.domain?.[0] ?? key;
  if (!isObject(graph) || !Array.isArray(graph["nodes"])) return open as Json;
  const nodes = graph["nodes"].filter(isObject);
  const left = (values: Readonly<Record<string, unknown>>): number => {
    const removed = new Set(nodes.filter((node) => {
      const where = node["where"];
      return isObject(where) && typeof where["param"] === "string" && Array.isArray(where["in"])
        && !where["in"].includes(values[where["param"]]);
    }).map((node) => node["id"]));
    for (let moved = true; moved;) {
      moved = false;
      for (const node of nodes) {
        if (removed.has(node["id"])) continue;
        if (Array.isArray(node["after"]) && node["after"].some((id) => removed.has(id))) { removed.add(node["id"]); moved = true; }
      }
    }
    return nodes.length - removed.size;
  };
  for (let changed = true; changed && left(open) === 0;) {
    changed = false;
    for (const key of Object.keys(open)) for (const one of params[key]?.domain ?? []) {
      if (left({ ...open, [key]: one }) === 0) continue;
      open[key] = one; changed = true; break;
    }
  }
  return open as Json;
};

const verdictOf = (source: Source, request: Request): Effect.Effect<Verdict> => {
  const open = opensOf(isObject(source.graph) ? paramsOf(source.graph, source.meta["params"]) : {}, isObject(source.graph) ? source.graph : {});
  const values = Object.keys(open).length === 0 ? undefined : open;
  return Effect.map(Effect.result(judged(source, { on: request.on, model: request.model, guesses: values })), (done): Verdict =>
    Result.isSuccess(done)
      ? { ok: true, ...(done.success.warnings.length === 0 ? {} : { warnings: done.success.warnings }) }
      : { ok: false, ...done.failure.said });
};
type Verdict = { readonly ok: boolean } & Readonly<Record<string, unknown>>;

const listed = (tags: readonly string[], check: boolean, request: Request): Effect.Effect<unknown, Refused> => Effect.gen(function* () {
  const { saved: all, broken } = yield* everySaved;
  const counts = new Map<string, number>();
  for (const source of all) for (const tag of cardOf(source).tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  const library: unknown[] = [];
  for (const source of all) {
    const card = cardOf(source);
    if (!tags.every((tag) => card.tags?.includes(tag))) continue;
    library.push({ ...card, ...(check ? { check: yield* verdictOf(source, request) } : {}) });
  }
  return { library, ...(counts.size === 0 ? {} : { tags: Object.fromEntries([...counts].sort()) }), ...(broken.length === 0 ? {} : { broken }) };
});

const described = (name: string, check: boolean, request: Request): Effect.Effect<unknown, Refused> => Effect.gen(function* () {
  const source = yield* savedGraph(name);
  const card = cardOf(source);
  const params = card.params ?? {};
  const values = Object.fromEntries(Object.entries(params).map(([key, param]) => [key, param.default ?? ""]));
  return {
    ...card, ...(check ? { check: yield* verdictOf(source, request) } : {}), graph: source.graph,
    launch: { from: card.name, ...(Object.keys(params).length === 0 ? {} : { values }) },
  };
});

const library = (request: Request): Effect.Effect<Reply, Refused> => request.name === undefined
  ? Effect.flatMap(request.tags === undefined ? Effect.succeed([]) : Effect.fromResult(tagsOf(request.tags.join(","))), (tags) => Effect.map(listed(tags, request.check === true, request), fine))
  : Effect.map(described(request.name, request.check === true, request), fine);

const harnesses = (): Effect.Effect<Reply, Refused> => Effect.gen(function* () {
  const { harnesses: all, on } = yield* readConfig;
  const beside = yield* installedHarnesses;
  return fine({ harnesses: { ...Object.fromEntries(beside.map((name) => [name, { installed: true }])), ...all }, ...(on === undefined ? {} : { on }) });
});
