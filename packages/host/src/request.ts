import * as Schema from "effect/Schema";

export const ACTIONS = [
  "run", "dispatch", "validate", "status", "wait", "list", "release", "amend", "diff", "retry", "kill", "stop", "steer", "save", "library", "harnesses",
] as const;

/** The words of each field of a request and of the options that only the command takes: the schema and the help both read them. */
export const WORDS = {
  run: "The id of a run. In its place `lane_key` names the last run of a lane.",
  graph: "A wf/1 graph: for run, validate, save, and as the whole new plan of amend and diff.",
  from: "The name of a saved graph, in place of `graph`.",
  on: "The harness whose agents do the work. Left out, the one this machine prefers.",
  model: "`<provider>/<model>` for the steps that name none. Left out, the harness picks.",
  name: "What to call the run, or the graph to save or to show.",
  values: "Values for the `{run.KEY}` in the graph, or a text for its first agents.",
  lane_key: "The lane the run takes: while a run with this key is not over, no second one starts.",
  lane_key_in_place: "The last run of this lane, in place of the id of a run.",
  team: "A label for people, of 1 to 64 characters.",
  items: "dispatch: the items, a run each. An item of an object may carry its own `values` and `name`.",
  values_template: "dispatch: the values of an item's run, a map; `{item}` in one is the item, and `{item.<field>}` a field of it.",
  lane_key_template: "dispatch: the lane of an item, in the same words. An empty one gives no lane.",
  concurrency: "How many agents may work at once, the items of a fan-out included. 4 when neither this nor the graph says it.",
  dry_run: "Judge the graph and start nothing. For run, validate, amend and diff.",
  gate: "release: the gate that asks.",
  answer: "release: one of its options, or your own words when it has none.",
  patch: 'amend, diff: `{"nodes": {"<step>": {"<field>": value or null}}}`, the fields that change.',
  accept: 'amend: the finished steps that may run again, or ["*"] for all.',
  step: "kill, steer: the step whose agent or command is ended, or whose agents get the text.",
  text: "steer: what the agents of the step are to know, those at work and those that start later.",
  whole: "retry: run a failed fan-out whole, and not only its failed items.",
  revision: "amend, release, steer, kill, retry: the revision of the run that the sender saw, as status and wait show it; give it before the gate or step, as for release and steer every word behind them is the answer or the text. A command sent for another revision is refused with `stale_revision` and changes nothing else; amend --dry-run checks it too. Left out, the command is carried out as it comes. stop takes none.",
  detail: "status, wait: every step in full, with what each step that has an answer output, and the file it is in.",
  limit: "list: how many of the newest runs, 50 when nobody says. Older ones that are not over are on it too; `more` is how many others there are, all of them over.",
  timeout_s: "wait: come back after so many seconds, whatever the run does. From 0 to a day.",
  description: "save: what the graph is for.",
  tags: "save, library: words to find a graph by.",
  params: "save: the values that a launch gives the graph, by key.",
  by: "save: whose graph it is.",
  source: "save: where the graph came from.",
  check: "library: judge each graph as a launch would.",
  approve: "the ids of the commands that this run may make, from what a refusal names; without, it says which it wants",
  add: "the file or the package of an adapter, which this makes known",
  owner: "the session that asks, as <harness>:<id>; otherwise found from the variables of its harness",
} as const;

const text = (key: keyof typeof WORDS) => Schema.optionalKey(Schema.String.annotate({ description: WORDS[key] }));
const flag = (key: keyof typeof WORDS) => Schema.optionalKey(Schema.Boolean.annotate({ description: WORDS[key] }));
const map = (key: keyof typeof WORDS) => Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown).annotate({ description: WORDS[key] }));

export const Request = Schema.Struct({
  action: Schema.Literals(ACTIONS),
  run: text("run"),
  graph: map("graph"),
  from: text("from"),
  on: text("on"),
  model: text("model"),
  name: text("name"),
  values: Schema.optionalKey(Schema.Union([Schema.Record(Schema.String, Schema.Unknown), Schema.String]).annotate({ description: WORDS.values })),
  lane_key: text("lane_key"),
  team: text("team"),
  items: Schema.optionalKey(Schema.Unknown.annotate({ description: WORDS.items })),
  values_template: Schema.optionalKey(Schema.Unknown.annotate({ description: WORDS.values_template })),
  lane_key_template: text("lane_key_template"),
  concurrency: Schema.optionalKey(Schema.Int.annotate({ description: WORDS.concurrency })),
  dry_run: flag("dry_run"),
  gate: text("gate"),
  answer: text("answer"),
  patch: map("patch"),
  accept: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: WORDS.accept })),
  step: text("step"),
  text: text("text"),
  whole: flag("whole"),
  revision: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })).annotate({ description: WORDS.revision })),
  detail: flag("detail"),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: WORDS.limit })),
  timeout_s: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 86400 })).annotate({ description: WORDS.timeout_s })),
  description: text("description"),
  tags: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: WORDS.tags })),
  params: map("params"),
  by: text("by"),
  source: text("source"),
  check: flag("check"),
});
export type Request = typeof Request.Type;
