// The verbs of the command as one table, which argv parsing, the help and the unknown-verb refusal all read.
import { ACTIONS, WORDS } from "./request.ts";

/** Every option that any verb takes, for `parseArgs`. Which verb may take which is in the table. */
export const OPTIONS = {
  from: { type: "string" }, on: { type: "string" }, model: { type: "string" }, name: { type: "string" },
  values: { type: "string" }, "lane-key": { type: "string" }, team: { type: "string" }, concurrency: { type: "string" }, limit: { type: "string" },
  "dry-run": { type: "boolean" }, approve: { type: "string" }, owner: { type: "string" }, items: { type: "string" },
  "values-template": { type: "string" }, "lane-key-template": { type: "string" }, detail: { type: "boolean" }, timeout: { type: "string" },
  graph: { type: "string" }, patch: { type: "string" }, accept: { type: "string" }, whole: { type: "boolean" }, revision: { type: "string" },
  run: { type: "string" }, description: { type: "string" }, tags: { type: "string" }, params: { type: "string" },
  by: { type: "string" }, source: { type: "string" }, check: { type: "boolean" }, add: { type: "string" },
} as const;

type Opt = keyof typeof OPTIONS;

type VerbShape = {
  readonly called: string;
  /** What each word behind the verb names, in its order; `any` when the words behind the first ones are the answer or the text. */
  readonly words: readonly string[] | "any";
  /** The options that stand in place of one of those words: given, the verb takes that word no more. */
  readonly instead?: Readonly<Partial<Record<Opt, string>>>;
  readonly what: string;
  /** Not a verb for people: the help does not list it. */
  readonly hidden?: true;
  /** The options the verb takes: what its function reads from a request, and no more. */
  readonly takes: readonly Opt[];
};

type Verb = VerbShape & { readonly name: string };

export const VERBS = {
  run: { called: "run <graph.json>", what: "starts a run in the background and prints its id",
    words: ["graph"], instead: { from: "graph" },
    takes: ["from", "on", "model", "name", "values", "lane-key", "team", "concurrency", "dry-run", "approve", "owner"] },
  dispatch: { called: "dispatch <graph.json>", what: "starts a run for each of --items",
    words: ["graph"], instead: { from: "graph" },
    takes: ["from", "on", "model", "name", "team", "concurrency", "items", "values-template", "lane-key-template", "approve", "owner"] },
  validate: { called: "validate <graph.json>", what: "says what is wrong with a graph",
    words: ["graph"], instead: { from: "graph" },
    takes: ["from", "on", "model", "values", "concurrency", "dry-run", "owner"] },
  status: { called: "status <run>", what: "where a run stands now",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["lane-key", "detail", "owner"] },
  wait: { called: "wait <run>", what: "where a run stands once it is over or asks something",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["lane-key", "detail", "timeout", "owner"] },
  list: { called: "list", what: "the newest runs, and all that are not over", words: [], takes: ["limit", "owner"] },
  release: { called: "release <run> <gate> <answer>", what: "answers a question of a run", words: "any",
    takes: ["revision", "lane-key", "owner"] },
  amend: { called: "amend <run>", what: "goes on with another plan, a graph or a patch of the run's own",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["graph", "patch", "accept", "revision", "lane-key", "name", "concurrency", "dry-run", "approve", "owner"] },
  diff: { called: "diff <run>", what: "says what another plan would do to a run",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["graph", "patch", "lane-key", "name", "concurrency", "dry-run", "owner"] },
  retry: { called: "retry <run>", what: "runs what failed again",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["whole", "revision", "lane-key", "owner"] },
  kill: { called: "kill <run> <step>", what: "ends the agent or the command of a step",
    words: ["run", "step"], instead: { "lane-key": "run" },
    takes: ["revision", "lane-key", "owner"] },
  stop: { called: "stop <run>", what: "ends a run",
    words: ["run"], instead: { "lane-key": "run" },
    takes: ["lane-key", "owner"] },
  steer: { called: "steer <run> <step> <text>", what: "gives the agents of a step a text; every word behind the step is the text", words: "any",
    takes: ["revision", "lane-key", "owner"] },
  save: { called: "save <name> <graph.json>", what: "keeps a graph, or a run's",
    words: ["name", "graph"], instead: { name: "name", run: "graph" },
    takes: ["run", "description", "tags", "params", "by", "source", "on", "model", "name", "owner"] },
  library: { called: "library [<name>]", what: "the saved graphs, or one of them",
    words: ["name"], instead: { name: "name" },
    takes: ["tags", "check", "on", "model", "name", "owner"] },
  inbox: { called: "inbox", what: "what the session that asks should hear of its runs, once", words: [],
    takes: ["owner"] },
  tick: { called: "tick", what: "starts a driver for every run that has lost its own, and says how many are going", words: [],
    takes: [] },
  harnesses: { called: "harnesses", what: "the harnesses of this machine; --add makes an adapter known", words: [],
    takes: ["add"] },
  mcp: { called: "mcp", what: "serves the tool `weef` on stdio", words: [],
    takes: [] },
  ask: { called: "ask", what: "does the one request on stdin, as JSON and in the words of that tool", words: [],
    takes: ["approve", "owner"] },
  drive: { called: "drive --run <run>", what: "drives one run for the background; no verb for people", hidden: true, words: [],
    takes: ["run"] },
} as const satisfies Record<(typeof ACTIONS)[number] | "inbox" | "tick" | "mcp" | "ask" | "drive", VerbShape>;

/** Options that the command itself takes, for a person, before any verb. */
export const ASKING: Readonly<Record<string, { readonly type: "boolean" }>> = {
  help: { type: "boolean" }, h: { type: "boolean" }, version: { type: "boolean" },
};

/** The version of the package that holds this command, read at run time. `src/` is one folder below it, and so is `dist/`. */
export const versionOf = async (): Promise<string> => {
  const here = new URL(".", import.meta.url);
  const { readFileSync } = await import("node:fs");
  const said = JSON.parse(readFileSync(new URL("../package.json", here), "utf8")) as { readonly version?: unknown };
  if (typeof said.version !== "string") throw new Error("the package of weef has no version");
  return said.version;
};

/** Every verb of the table, hidden ones too, in the order of the table. */
const everyVerb = (): readonly Verb[] => Object.entries(VERBS).map(([name, verb]): Verb => ({ name, ...verb }));

export const verbNamed = (name: string): Verb | undefined => everyVerb().find((verb) => verb.name === name);

/** The refusal of a verb that is given words it does not take, each one named; none when it takes them all. */
export const tooManyWords = (verb: Verb, given: Readonly<Record<string, unknown>>, rest: readonly string[]): string | undefined => {
  if (verb.words === "any") return undefined;
  const stood = Object.entries(verb.instead ?? {}).flatMap(([option, word]) => (given[option] !== undefined && word !== undefined ? [word] : []));
  const takes = verb.words.filter((word) => !stood.includes(word));
  if (rest.length <= takes.length) return undefined;
  const extra = rest.slice(takes.length).map((word) => `'${word}'`);
  const named = extra.length === 1 ? extra[0] : `${extra.slice(0, -1).join(", ")} and ${extra.at(-1) ?? ""}`;
  const what = takes.length === 0 ? "no word" : takes.map((word) => `one ${word}`).join(" and ");
  return `${verb.name} takes ${what}, and ${named} ${extra.length === 1 ? "is a word" : "are words"} too many`;
};

const peopleVerbs = (): readonly Verb[] => everyVerb().filter((verb) => verb.hidden !== true);

const fieldOf = (flag: Opt): keyof typeof WORDS => {
  if (flag === "dry-run") return "dry_run";
  if (flag === "lane-key") return "lane_key";
  if (flag === "timeout") return "timeout_s";
  if (flag === "values-template") return "values_template";
  if (flag === "lane-key-template") return "lane_key_template";
  return flag;
};

/** The words beside an option in the help of a verb: plain data, and where a flag means something else for a verb, that. */
const described = (verb: Verb, flag: Opt): string => {
  if (flag === "lane-key" && verb.name !== "run") return WORDS.lane_key_in_place;
  return WORDS[fieldOf(flag)];
};

const optionWord = (flag: Opt): string =>
  `--${flag}${OPTIONS[flag].type === "string" ? (flag === "approve" ? " <ids>" : " <text>") : ""}`;

/** The words of one verb: how it is called, what it is for, and its options with what each is for. */
export const helpOf = (verb: Verb): string => [
  `weef ${verb.called}`,
  `    ${verb.what}`,
  "",
  "options:",
  ...verb.takes.map((flag) => `  ${optionWord(flag).padEnd(28)}${described(verb, flag)}`),
  "",
  "`--help` at the end prints this text. Each verb prints one JSON object.",
  "",
].join("\n");

export const EXIT_CODES = [
  { code: 0, what: "it did what it says, or the run is done, partial or held" },
  { code: 1, what: "the run ended otherwise" },
  { code: 2, what: "refused" },
  { code: 3, what: "the run did not take it" },
  { code: 4, what: "nothing has carried it out yet" },
] as const;

export const helpText = (): string => [
  "weef: run graphs of agents. Each verb prints one JSON object.",
  "",
  ...peopleVerbs().map((verb) => `  weef ${verb.called.padEnd(32)}${verb.what}`),
  "",
  "The session that asks is found by the variables of its harness, or named with --owner <harness>:<id>. What it starts is its own.",
  "`--lane-key <key>` in place of <run> names the last run of a lane. A file that is `-` is read from stdin.",
  "`weef <verb> --help` shows the words and the options of that verb.",
  "",
  "Exit codes:",
  ...EXIT_CODES.map(({ code, what }) => `  ${String(code)}  ${what}`),
  "",
].join("\n");

/** The verbs for people, as the list of a refusal: `run, dispatch, …, or ask`. */
export const verbsList = (): string => {
  const names = peopleVerbs().map((verb) => verb.name);
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1] ?? ""}`;
};
