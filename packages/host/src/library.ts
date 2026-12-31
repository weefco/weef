// The saved graphs of this weef home, one JSON file per name: a graph or `{meta, graph}`; `general/<name>` ships with the
// host and is only read.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { withIncludes, type Included, type Inner } from "./include.ts";
import { isObject, type Json } from "./json.ts";
import { libraryRoot, makeDir } from "./places.ts";
import { because, Refused } from "./refused.ts";
import { paramsOf, type Param } from "./values.ts";

const SHELF = "general/";
const NAME = new RegExp(`^(${SHELF})?[a-z0-9][a-z0-9_.-]{0,63}$`, "u");

const shelfRoot = (): string => process.env["WEEF_SHELF"] || join(import.meta.dirname, "../library/general");
const isShelf = (name: string): boolean => name.startsWith(SHELF);

export type Source = {
  readonly graph: unknown;
  /** What its saver said of it. */
  readonly meta: Json;
  /** Its name in the library, when that is where it comes from. */
  readonly from?: string;
  readonly includes: readonly string[];
  readonly notes: readonly string[];
  /** `Included.inner`. */
  readonly inner?: readonly Inner[];
};

export function turnLimitWarning(graph: Json): string | undefined {
  const isSet = (holder: Json): boolean => holder["max_turns"] !== undefined && holder["max_turns"] !== null;
  const steps = (Array.isArray(graph["nodes"]) ? graph["nodes"] : []).flatMap((step) =>
    isObject(step) && isSet(step) && typeof step["id"] === "string" ? [step["id"]] : []);
  const defaults = isObject(graph["defaults"]) && isSet(graph["defaults"]);
  if (steps.length === 0 && !defaults) return undefined;
  const named = [...(defaults ? ["defaults"] : []), ...steps.slice(0, 5)];
  const extra = Math.max(0, steps.length - 5);
  const where = `${named.join(", ")}${extra === 0 ? "" : ` and ${String(extra)} more`}`;
  return `max_turns: set on ${where}. weef holds an agent to it: at the limit the agent is told in the same session that it has reached its limit and has as many turns again, not the task once more; that happens as often as retry.bounded says, and then its step ends with cap_exhausted and the steps that need it do not start`;
}

export type Entry = { readonly graph: Json; readonly meta: Json };
type Broken = { readonly broken: string };

/** A name as the library writes it, or why it is none. */
export function nameOf(said: string): Result.Result<string, Refused> {
  const name = said.trim().toLowerCase();
  if (!NAME.test(name)) return Result.fail(new Refused(`invalid library name '${said}': small letters, digits and - _ . and at most 64`, 2, "library_name"));
  return Result.succeed(name);
}

const placeOf = (name: string): string => join(libraryRoot(), `${name}.json`);
const fileOf = (name: string): string => isShelf(name) ? join(shelfRoot(), `${name.slice(SHELF.length)}.json`) : placeOf(name);

export function inEntry(data: unknown): Entry | Broken {
  if (!isObject(data)) return { broken: "it is no JSON object" };
  const wrapped = isObject(data["graph"]);
  if (wrapped && Array.isArray(data["nodes"])) return { broken: "it is a graph and holds another" };
  const graph = wrapped ? data["graph"] as Json : data;
  const nodes = graph["nodes"];
  // A graph whose steps are all in the saved ones it includes has an empty list of its own.
  const hasInclude = Array.isArray(graph["include"]) && graph["include"].length > 0;
  if (!Array.isArray(nodes) || !nodes.every(isObject) || (nodes.length === 0 && !hasInclude)) return { broken: "it has no list of steps" };
  return { graph, meta: wrapped && isObject(data["meta"]) ? data["meta"] : {} };
}

function readOf(name: string): Entry | Broken | undefined {
  const file = fileOf(name);
  if (!existsSync(file)) return undefined;
  try {
    return inEntry(JSON.parse(readFileSync(file, "utf8")));
  } catch (cause) {
    return { broken: cause instanceof Error ? cause.message : String(cause) };
  }
}

const cannotUse = (name: string, { broken }: Broken): Refused =>
  new Refused(`library graph '${name}' cannot be used: ${broken}; it is ${fileOf(name)}`, 2, "library_not_found");

/** A graph with those that it includes in it. `name` is its own, which none of them may include again. */
function wholeResult(graph: Json, name?: string): Result.Result<Included, Refused> {
  return withIncludes(graph, (other) => {
    const named = nameOf(other);
    if (Result.isFailure(named)) return undefined;
    const entry = readOf(named.success);
    if (entry !== undefined && "broken" in entry) throw cannotUse(other, entry);
    return entry?.graph;
  }, name === undefined ? [] : [name]);
}

/** A graph with the ones it includes in it; a file the library holds that cannot be used is a refusal, anything else a bug. */
function wholeChecked(graph: Json, name?: string): Result.Result<Included, Refused> {
  try {
    return wholeResult(graph, name);
  } catch (cause) {
    if (cause instanceof Refused) return Result.fail(cause);
    throw cause;
  }
}

/** A graph with the saved ones it includes in it, read from the library now. */
export const whole = (graph: Json, name?: string): Effect.Effect<Included, Refused> =>
  Effect.suspend(() => Effect.fromResult(wholeChecked(graph, name)));

export const savedGraph = (said: string): Effect.Effect<Source, Refused> =>
  Effect.suspend(() => Effect.fromResult(Result.gen(function* () {
    const name = yield* nameOf(said);
    const entry = readOf(name);
    if (entry === undefined) {
      const asTyped = said.trim();
      if (asTyped !== name && !isShelf(name) && existsSync(join(libraryRoot(), `${asTyped}.json`))) {
        return yield* Result.fail(new Refused(`a library name has small letters only: the file is '${asTyped}.json' and its name would be '${name}'`, 2, "library_name"));
      }
      const closest = (yield* namesIn()).filter((one) => one.includes(name) || name.includes(one) || one.slice(0, 3) === name.slice(0, 3)).slice(0, 5);
      const root = isShelf(name) ? shelfRoot() : libraryRoot();
      return yield* Result.fail(new Refused(
        `no library graph named '${name}' in ${root}${closest.length === 0 ? "" : `; closest: ${closest.join(", ")}`}`,
        2, "library_not_found", { closest },
      ));
    }
    if ("broken" in entry) return yield* Result.fail(cannotUse(name, entry));
    const made = wholeChecked(entry.graph, name);
    if (Result.isFailure(made)) return yield* Result.fail(made.failure);
    return { graph: made.success.graph, meta: entry.meta, from: name, includes: made.success.names, notes: made.success.notes, inner: made.success.inner };
  })));

/** The names of the graphs in the folder of the shelf or of the home, or why they cannot be read. */
const namesIn = (): Result.Result<readonly string[], Refused> => {
  const root = libraryRoot();
  try {
    return Result.succeed(existsSync(root) ? readdirSync(root).filter((file) => file.endsWith(".json")).map((file) => basename(file, ".json")).sort() : []);
  } catch (why) {
    return Result.fail(new Refused(`${root} cannot be read: ${because(why)}`, 2, "library_unreadable"));
  }
};

/** What there is to say of a saved graph without running it. */
type Card = {
  readonly name: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly owner?: string;
  readonly source?: string;
  readonly nodes: number;
  readonly gates: number;
  readonly fanouts: number;
  /** The values that a launch gives it. */
  readonly params?: Readonly<Record<string, Param>>;
  readonly includes?: readonly string[];
};

export function cardOf({ graph, meta, from = "", includes }: Source): Card {
  const all = graph as Json;
  const nodes = all["nodes"] as readonly Json[];
  const { owner, source } = isObject(all["provenance"]) ? all["provenance"] : {} as Json;
  const text = (key: string, ...said: readonly unknown[]): Json => {
    const first = said.find((one) => typeof one === "string" && one.trim() !== "");
    return first === undefined ? {} : { [key]: first };
  };
  const tags = Array.isArray(meta["tags"]) ? [...new Set(meta["tags"].flatMap((tag: unknown) => typeof tag === "string" && isTag(tag.trim().toLowerCase()) ? tag.trim().toLowerCase() : []))] : [];
  const params = paramsOf(all, meta["params"]);
  return {
    name: from, ...text("description", meta["description"], all["description"]), ...(tags.length === 0 ? {} : { tags }), ...text("owner", owner), ...text("source", source),
    nodes: nodes.length, gates: nodes.filter(({ type }) => type === "gate").length, fanouts: nodes.filter((step) => "fanout" in step).length,
    ...(Object.keys(params).length === 0 ? {} : { params }), ...(includes.length === 0 ? {} : { includes }),
  };
}

/** Every saved graph, and why a file among them is none. */
export const everySaved: Effect.Effect<{ readonly saved: readonly Source[]; readonly broken: readonly { readonly name: string; readonly why: string }[] }, Refused> = Effect.gen(function* () {
  const saved: Source[] = [];
  const broken: { name: string; why: string }[] = [];
  for (const name of yield* Effect.fromResult(namesIn())) {
    const named = nameOf(name);
    // A file whose own name the library could not have is no library graph, whatever it holds.
    if (Result.isSuccess(named) && named.success !== name) {
      broken.push({ name, why: `a library name has small letters only: '${name}.json' would be '${named.success}.json'` });
      continue;
    }
    const found = yield* Effect.result(savedGraph(name));
    if (Result.isSuccess(found)) saved.push(found.success);
    else broken.push({ name, why: found.failure.message });
  }
  return { saved, broken };
});

const FACETS = ["domain", "note", "repo", "risk", "use_case"];
/** `word`, or `facet:value` for one of the facets. */
const isTag = (tag: string): boolean => /^[a-z0-9][a-z0-9_.-]{0,31}$/u.test(tag)
  || (tag.length <= 48 && /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/u.test(tag) && FACETS.includes(tag.slice(0, tag.indexOf(":"))));

/** Tags as a person says them, or why they are none. */
export function tagsOf(said: string): Result.Result<readonly string[], Refused> {
  const tags = [...new Set(said.split(",").map((tag) => tag.trim().toLowerCase()))];
  const strange = tags.filter((tag) => !isTag(tag));
  if (tags.length > 10 || strange.length > 0) {
    return Result.fail(new Refused(`tags are 1 to 10 words of small letters, digits and - _ . or facet:value with ${FACETS.join(", ")} as the facet${strange.length === 0 ? "" : `, and not '${strange.join("', '")}'`}`));
  }
  return Result.succeed(tags);
}

type Said = {
  readonly description?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly params?: unknown;
  readonly owner?: string | undefined;
  readonly source?: string | undefined;
};

/** How long one save waits for its turn at the library's lock. */
const TURN_MS = 30_000;

/** Puts a graph into the library over the one with that name, keeping what nobody says this time and the user as owner,
 *  one save at a time. */
export const keep = (name: string, entry: Entry, said: Said): Effect.Effect<void, Refused> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        makeDir(libraryRoot());
        // A file beside the graphs that one process at a time takes; SQLite gives the lock back however its process ends.
        return new DatabaseSync(join(libraryRoot(), ".lock.sqlite"), { timeout: TURN_MS });
      },
      catch: (why) => new Refused(`${libraryRoot()} cannot be written: ${because(why)}`, 2, "home_unwritable"),
    }),
    (turn) => Effect.suspend(() => {
      try {
        turn.exec("BEGIN EXCLUSIVE");
      } catch (cause) {
        if (cause instanceof Error && /locked/u.test(cause.message)) {
          return Effect.fail(new Refused(`other saves have had the library for ${String(TURN_MS / 1000)} s: nothing was saved, try again`));
        }
        throw cause;
      }
      return kept(name, entry, said);
    }),
    (turn) => Effect.sync(() => { turn.close(); }),
  );

const kept = (name: string, { graph, meta: own }: Entry, { description, tags, params, owner, source }: Said): Effect.Effect<void, Refused> =>
  Effect.suspend(() => Effect.fromResult(Result.gen(function* () {
    // An agent works for one run, and the library is everybody's.
    const run = process.env["WEEF_RUN"];
    if (run) return yield* Result.fail(new Refused(`an agent of the run in ${run} may not save into the library: let it write the graph to a file`, 2, "lane_shelf_write"));
    if (isShelf(name)) return yield* Result.fail(new Refused(`invalid library name '${name}': the shelf '${SHELF.slice(0, -1)}' is only read, and nobody saves into it`, 2, "library_name"));
    for (const [what, said, most] of [["description", description, 200], ["owner", owner, 64], ["source", source, 512]] as const) {
      if (said !== undefined && (said.trim() === "" || said.length > most)) {
        return yield* Result.fail(new Refused(`${what} must be a non-empty text of at most ${String(most)} characters`));
      }
    }
    if (params !== undefined && !(isObject(params) && Object.entries(params).every(([key, value]) => /^[A-Za-z_]\w*$/u.test(key) && isObject(value)))) {
      return yield* Result.fail(new Refused("params maps each key to an object, as in {\"TOPIC\": {\"desc\": \"what to report on\"}}"));
    }
    const file = placeOf(name);
    const before = existsSync(file) ? readOf(name) : undefined;
    if (before !== undefined && "broken" in before) {
      return yield* Result.fail(new Refused(`the '${name}' that is there cannot be read, and what it says of itself would be lost: ${before.broken}; repair or remove ${file}`));
    }
    const { description: was, ...kept } = before?.meta ?? {};
    // A graph that describes itself does so better than what was said of the one before.
    const old = "description" in graph ? undefined : was ?? before?.graph["description"];
    const meta = {
      ...(old === undefined ? {} : { description: old }), ...kept, ...own, ...(description === undefined ? {} : { description }), ...(tags === undefined ? {} : { tags }),
      ...(params === undefined ? {} : { params }),
    };
    // Whose the copy is stays unless somebody says; only the first save takes the name of the user.
    const wasBy = isObject(before?.graph["provenance"]) ? before.graph["provenance"]["owner"] : undefined;
    const by = owner ?? (typeof wasBy === "string" ? wasBy : userInfo().username);
    const wasFrom = isObject(before?.graph["provenance"]) ? before.graph["provenance"]["source"] : undefined;
    const from = source ?? (typeof wasFrom === "string" ? wasFrom : undefined);
    const provenance = { owner: by, ...(from === undefined ? {} : { source: from }), saved_at: new Date().toISOString() };
    try {
      makeDir(dirname(file));
      // Whoever reads it meanwhile reads the old one or the new one.
      const half = `${file}.${String(process.pid)}`;
      writeFileSync(half, `${JSON.stringify({ meta, graph: { ...graph, name: basename(file, ".json"), provenance } }, null, 2)}\n`);
      renameSync(half, file);
    } catch (why) {
      return yield* Result.fail(new Refused(`${file} cannot be written: ${because(why)}`, 2, "home_unwritable"));
    }
    return undefined;
  })));
