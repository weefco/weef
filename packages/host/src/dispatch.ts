// One graph for a list of items: each item is a run in its own lane, and one whose lane has a live run starts nothing.
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { allowedIn, NEEDED } from "./approval.ts";
import { capOf, readConfig } from "./config.ts";
import { isObject, type Json } from "./json.ts";
import { runOf as runOfLane } from "./lanes.ts";
import { startable, started, type Launch } from "./launch.ts";
import type { Source } from "./library.ts";
import { poolFile } from "./places.ts";
import { Refused } from "./refused.ts";
import { isOver, runOf, type State } from "./runs.ts";
import { fullPool } from "./seats.ts";

type Row = { readonly item: string } & (
  | { readonly state: "admitted"; readonly run: string; readonly warnings?: readonly string[] }
  /** The lane of the item has this run, which is not over. */
  | { readonly state: "held"; readonly reason: "dedup"; readonly run: string; readonly runState: State }
  | { readonly state: "held"; readonly reason: "seat-wait"; readonly seats: NonNullable<ReturnType<typeof fullPool>> }
  | { readonly state: "refused"; readonly reason: string; readonly errorType?: string }
);

type Dispatched = { readonly dispatched: number; readonly admitted: number; readonly held: number; readonly refused: number; readonly rows: readonly Row[] };

type Batch = {
  readonly items: unknown;
  /** The values of the run of an item. `{item}` in one is the item, and `{item.<field>}` a field of it. */
  readonly valuesTemplate?: unknown;
  /** The lane of an item, in the same words. An empty one gives no lane, so that every item starts a run. */
  readonly laneKeyTemplate?: string | undefined;
};

/** Starts the runs in item order once every item is judged; a command nobody allowed for any item refuses the batch, and an
 *  item refused for its own reason is a row. */
export const dispatch = (source: Source, launch: Omit<Launch, "values" | "laneKey">, { items, valuesTemplate = {}, laneKeyTemplate }: Batch): Effect.Effect<Dispatched, Refused> => Effect.gen(function* () {
  if (!Array.isArray(items) || items.length === 0) return yield* Effect.fail(new Refused("dispatch needs a non-empty list of items: texts, objects or other JSON values", 2, "dispatch_items"));
  if (!isObject(valuesTemplate)) return yield* Effect.fail(new Refused("the values template of dispatch is a map", 2, "dispatch_template"));
  const cap = capOf(yield* readConfig);
  const graphName = launch.name ?? (isObject(source.graph) && typeof source.graph["name"] === "string" ? source.graph["name"] : "workflow");

  // A short hash keeps names that share a slug apart; the same name keeps its lanes.
  const slugged = slug(graphName);
  const lane = slugged === graphName ? slugged : `${slugged}-${createHash("sha256").update(graphName).digest("hex").slice(0, 6)}`;

  /** The launch of one item, judged, with the commands that it runs allowed. Writes nothing. */
  const planned = (value: unknown): Effect.Effect<Launch, Refused> => Effect.gen(function* () {
    const { key, item } = itemOf(value);
    const own: Json = isObject(value) ? value : {};
    const put = (text: string): Effect.Effect<string, Refused> => Effect.fromResult(filledWith(text, item, own));
    const laneKey = laneKeyTemplate === undefined ? `${launch.team === undefined ? "" : `${launch.team}/`}dispatch-${lane}-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`
      : laneKeyTemplate === "" ? undefined : yield* put(laneKeyTemplate);
    if ("values" in own && !isObject(own["values"])) return yield* Effect.fail(new Refused("dispatch_item: values must be an object", 2, "dispatch_item"));
    // No prototype, so that a value named `__proto__` is a key like any other.
    const context: Record<string, unknown> = Object.create(null);
    for (const [key, text] of Object.entries(valuesTemplate)) context[key] = typeof text === "string" ? yield* put(text) : text;
    if (isObject(own["values"])) {
      for (const [key, value] of Object.entries(own["values"])) context[key] = value;
    }
    const named = typeof own["name"] === "string" ? own["name"] : undefined;
    const plan: Launch = {
      ...launch, laneKey, ...(named === undefined ? {} : { name: named }), ...(Object.keys(context).length === 0 ? {} : { values: context }),
    };
    yield* Effect.fromResult(allowedIn((yield* startable(source, plan)).run.launch.graph, launch.approve));
    return plan;
  });

  const attempt = (item: string, plan: Launch): Effect.Effect<Row, Refused> => Effect.gen(function* () {
    const held = plan.laneKey === undefined ? undefined : yield* runOfLane(plan.laneKey);
    if (held !== undefined && !(yield* isOver(held))) return { item, state: "held", reason: "dedup", run: held, runState: (yield* runOf(held)).status.state };
    const seats = yield* Effect.try({
      try: () => fullPool(poolFile(), cap),
      catch: (cause) => cause instanceof Refused ? cause : new Refused(cause instanceof Error ? cause.message : String(cause)),
    });
    if (seats !== undefined) return { item, state: "held", reason: "seat-wait", seats };
    const made = yield* started(source, plan);
    if ("taken" in made) return { item, state: "held", reason: "dedup", run: made.taken, runState: (yield* runOf(made.taken)).status.state };
    return { item, state: "admitted", run: made.id, ...(made.warnings.length === 0 ? {} : { warnings: made.warnings }) };
  });

  const plans: { readonly item: string; readonly plan: Result.Result<Launch, Refused> }[] = [];
  for (const value of items) {
    const plan = yield* Effect.result(planned(value));
    if (Result.isFailure(plan) && plan.failure.type === NEEDED) return yield* Effect.fail(plan.failure);
    plans.push({ item: itemOf(value).item, plan });
  }
  const rows: Row[] = [];
  for (const { item, plan } of plans) {
    const done: Result.Result<Row, Refused> = Result.isSuccess(plan) ? yield* Effect.result(attempt(item, plan.success)) : Result.fail(plan.failure);
    if (Result.isSuccess(done)) {
      rows.push(done.success);
      continue;
    }
    // A home that cannot be written, or a file of a newer weef, refuses the batch whole: no item of it can start.
    if (done.failure.type === "home_unwritable" || done.failure.type === "store_newer") return yield* Effect.fail(done.failure);
    const { message, type } = done.failure;
    rows.push({ item, state: "refused", reason: message, ...(type === undefined ? {} : { errorType: type }) });
  }
  const count = (state: Row["state"]): number => rows.filter((row) => row.state === state).length;
  return { dispatched: rows.length, admitted: count("admitted"), held: count("held"), refused: count("refused"), rows };
});

/** What makes an item the same as another, and the words that name it: its `key`, a text itself, and else its JSON with the keys
 *  in order. A number, a list or another bare value is marked, so that no text is taken for it. An object is not, because the lanes of
 *  runs that are going are named by it. */
const itemOf = (item: unknown): { readonly key: string; readonly item: string } => {
  if (typeof item === "string") return { key: item, item };
  if (isObject(item) && typeof item["key"] === "string" && item["key"].trim() !== "") return { key: item["key"], item: item["key"] };
  const shown = canonical(item);
  return { key: isObject(item) ? shown : `json:${shown}`, item: shown };
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, one: unknown) => isObject(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => a < b ? -1 : 1)) : one);

const slug = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 24) || "graph";

/** `text` with `{item}` the item, and `{item.<field>}` a field of it. */
const filledWith = (text: string, item: string, own: Json): Result.Result<string, Refused> => {
  let no: Refused | undefined;
  const filled = text.replace(/\{item(?:\.([^{}]*))?\}/gu, (_whole, field?: string) => {
    if (field === undefined) return item;
    if (!Object.hasOwn(own, field)) {
      no ??= new Refused(`dispatch_item_template: unknown item field '${field}'`, 2, "dispatch_item_template");
      return "";
    }
    const one = own[field];
    return typeof one === "string" ? one : canonical(one);
  });
  return no === undefined ? Result.succeed(filled) : Result.fail(no);
};
