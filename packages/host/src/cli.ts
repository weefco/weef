#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { parseGraph } from "@weefco/weef-core";
import { NEEDED } from "./approval.ts";
import { sessionThatAsks } from "./harnesses.ts";
import { isObject, type Json } from "./json.ts";
import type { CallOf } from "./adapter.ts";
import { because, Refused } from "./refused.ts";
import { ACTIONS, Request } from "./request.ts";

import { ASKING, helpOf, helpText, OPTIONS, tooManyWords, verbNamed, verbsList, versionOf } from "./usage.ts";

const PARSE = { ...OPTIONS, ...ASKING };

type Words = {
  readonly verb: string;
  readonly rest: readonly string[];
  readonly given: ReturnType<typeof parseArgs<{ readonly options: typeof OPTIONS; readonly allowPositionals: true }>>["values"];
};

/** Where `steer` and `release` name the step or the gate in argv: the second word, or the first when `--lane-key` stands in for the run. */
const lastWordAt = (args: readonly string[]): number | undefined => {
  const { tokens } = parseArgs({ args, allowPositionals: true, options: PARSE, strict: false, tokens: true });
  const [verb, first, second] = tokens.filter((token) => token.kind === "positional");
  if (verb?.value !== "steer" && verb?.value !== "release") return undefined;
  const isByLane = tokens.some((token) => token.kind === "option" && token.name === "lane-key" && token.index < (first?.index ?? 0));
  return (isByLane ? first : second)?.index;
};

type Asked =
  | { readonly kind: "help"; readonly verb?: string }
  | { readonly kind: "version" }
  | { readonly kind: "words" };

const askedOf = (args: readonly string[]): Asked => {
  const at = lastWordAt(args);
  const { tokens } = parseArgs({ args: at === undefined ? args : args.slice(0, at + 1), allowPositionals: true, options: PARSE, strict: false, tokens: true });
  if (tokens.some((token) => token.kind === "option" && (token.name === "help" || token.name === "h"))) {
    const [verb] = tokens.filter((token) => token.kind === "positional");
    return { kind: "help", ...(verb === undefined ? {} : { verb: verb.value }) };
  }
  if (tokens.some((token) => token.kind === "option" && token.name === "version")) return { kind: "version" };
  const [first, second] = tokens.filter((token) => token.kind === "positional");
  if (first?.value === "help") return { kind: "help", ...(second === undefined ? {} : { verb: second.value }) };
  return { kind: "words" };
};

const usageOf = (question: Extract<Asked, { readonly kind: "help" }>): Effect.Effect<string, Refused> => {
  if (question.verb === undefined) return Effect.succeed(helpText());
  const verb = verbNamed(question.verb);
  if (verb === undefined || verb.hidden === true) return Effect.fail(new Refused(`there is no verb '${question.verb}': ${verbsList()}`));
  return Effect.succeed(helpOf(verb));
};

const words: Effect.Effect<Words, Refused> = Effect.try({
  try: () => {
    const args = process.argv.slice(2);
    const at = lastWordAt(args);
    const part = at === undefined ? args : args.slice(0, at + 1);
    const { tokens } = parseArgs({ args: part, allowPositionals: true, options: PARSE, strict: false, tokens: true });
    const [said = { value: "" }] = tokens.filter((token) => token.kind === "positional");
    const verb = said.value;
    const known = verbNamed(verb);
    if (known === undefined) throw new Error(verb === "" ? `say what to do: ${verbsList()}` : `there is no verb '${verb}': ${verbsList()}`);
    const takes = new Set<string>(known.takes);
    const flags = tokens.filter((token) => token.kind === "option").map((token) => token.name);
    const foreign = flags.find((flag) => !takes.has(flag) && !Object.hasOwn(ASKING, flag));
    if (foreign !== undefined) throw new Error(`${verb} does not take --${foreign}: ${verb} --help lists its options`);
    const { values: given, positionals: [, ...rest] } = parseArgs({ args: part, allowPositionals: true, options: OPTIONS });
    const tooMany = tooManyWords(known, given, rest);
    if (tooMany !== undefined) throw new Error(tooMany);
    const text = at === undefined ? [] : args.slice(at + 1);
    return { verb, rest: [...rest, ...(text[0] === "--" ? text.slice(1) : text)], given };
  },
  catch: (cause) => new Refused((cause as Error).message),
});

const textIn = (file: string): Effect.Effect<string, Refused> => Effect.suspend(() =>
  file !== "-" && !existsSync(file) ? Effect.fail(new Refused(`there is no file '${file}'`)) : Effect.try({
    try: () => readFileSync(file === "-" ? 0 : file, "utf8"),
    catch: (cause) => new Refused(`${file} cannot be read: ${because(cause)}`),
  }));

const graphIn = (file: string): Effect.Effect<Json, Refused> => Effect.flatMap(textIn(file), (text) => {
  const parsed = parseGraph(file, text);
  if ("refused" in parsed) return Effect.fail(new Refused(parsed.refused.error, 2, parsed.refused.errorType));
  return isObject(parsed.graph) ? Effect.succeed(parsed.graph) : Effect.fail(new Refused(`${file} holds no graph: a graph is a JSON object`));
});

/** The value of an option that takes JSON or a file of it. What begins like a map, a list or a text is JSON. */
const jsonOf = (option: string, given: string): Effect.Effect<unknown, Refused> => Effect.flatMap(/^\s*[[{"]/u.test(given) ? Effect.succeed(given) : textIn(given), (text) =>
  Effect.try({ try: () => JSON.parse(text) as unknown, catch: (cause) => new Refused(`--${option} is no JSON: ${(cause as Error).message}`) }));

const numberOf = (option: string, given: string): Effect.Effect<number, Refused> =>
  given.trim() !== "" && Number.isFinite(Number(given)) ? Effect.succeed(Number(given)) : Effect.fail(new Refused(`--${option} takes a number, and '${given}' is none`));

/** A count or a revision is a whole number from zero up that a number holds exactly, as a request carries it. */
const wholeOf = (option: string, given: string): Effect.Effect<number, Refused> =>
  /^\d+$/u.test(given.trim()) && Number.isSafeInteger(Number(given)) ? Effect.succeed(Number(given)) : Effect.fail(new Refused(`--${option} takes a whole number, 0 or more, that a number holds exactly, and '${given}' is none`));


/** Leaves out what nobody gave, because a key that is there without a value is no request. */
const only = <T extends object>(all: T): { readonly [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as { readonly [K in keyof T]?: Exclude<T[K], undefined> };

const requestOf = ({ verb, rest, given }: Words): Effect.Effect<Request, Refused> => Effect.gen(function* () {
  const action = ACTIONS.find((one) => one === verb);
  if (action === undefined) return yield* Effect.fail(new Refused(`there is no verb '${verb}': ${verbsList()}`));
  const laneKey = given["lane-key"];
  // `run` starts something, and has a file where the others have the id of a run.
  const starts = action === "run" || action === "validate" || action === "dispatch";
  const ofRun = !starts && !["save", "library", "list", "harnesses"].includes(action);
  const [first, ...others] = ofRun && laneKey === undefined ? rest : [undefined, ...rest];
  const file = starts ? rest[0] : action === "save" ? (given.name === undefined ? rest[1] : rest[0]) : given.graph;
  const values = given.values === undefined ? undefined : yield* jsonOf("values", given.values);
  if (values !== undefined && typeof values !== "string" && !isObject(values)) return yield* Effect.fail(new Refused("--values is a map of values, or a text for the first agents"));
  const patch = given.patch === undefined ? undefined : yield* jsonOf("patch", given.patch);
  if (patch !== undefined && !isObject(patch)) return yield* Effect.fail(new Refused("--patch is a map"));
  const params = given.params === undefined ? undefined : yield* jsonOf("params", given.params);
  if (params !== undefined && !isObject(params)) return yield* Effect.fail(new Refused("--params is a map"));
  const items = given.items === undefined ? undefined : yield* jsonOf("items", given.items);
  const valuesTemplate = given["values-template"] === undefined ? undefined : yield* jsonOf("values-template", given["values-template"]);
  return {
    action,
    ...only({
      run: action === "save" ? given.run : ofRun ? first : undefined, graph: file === undefined ? undefined : yield* graphIn(file), from: given.from, on: given.on, model: given.model,
      name: action === "save" || action === "library" ? (given.name ?? rest[0]) : given.name, values, lane_key: laneKey, team: given.team, dry_run: given["dry-run"], patch, whole: given.whole, detail: given.detail,
      items, values_template: valuesTemplate, lane_key_template: given["lane-key-template"],
      revision: given.revision === undefined ? undefined : yield* wholeOf("revision", given.revision),
      concurrency: given.concurrency === undefined ? undefined : yield* numberOf("concurrency", given.concurrency), limit: given.limit === undefined ? undefined : yield* wholeOf("limit", given.limit), timeout_s: given.timeout === undefined ? undefined : yield* numberOf("timeout", given.timeout),
      gate: action === "release" ? others[0] : undefined, answer: action === "release" ? others.slice(1).join(" ") || undefined : undefined, step: action === "kill" || action === "steer" ? others[0] : undefined, text: action === "steer" ? others.slice(1).join(" ") : undefined,
      accept: given.accept?.split(","), description: given.description, tags: given.tags?.split(","), params, by: given.by, source: given.source, check: given.check,
    }),
  };
});

const requestIn = (text: string): Effect.Effect<Request, Refused> =>
  Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(Request), { onExcessProperty: "error" })(text), (why) => new Refused(`that is no request: ${why.message}`));

const shellWord = (word: string): string => /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
const callOf: CallOf = (action, run, args) =>
  ["weef", action, run, ...Object.entries(args).flatMap(([name, one]) => typeof one === "string" ? [shellWord(one)] : [`--${name}`, shellWord(JSON.stringify(one))])].join(" ");

const print = (value: unknown): Effect.Effect<void> => printText(`${JSON.stringify(value, null, 2)}\n`);

/** Writes text for a person to stdout, and is over when the pipe has it: `process.exit` drops what a pipe has not taken yet. A reader
 *  that has seen enough closes the pipe, which is no fault of the command. */
const printText = (text: string): Effect.Effect<void> => Effect.callback<void>((resume) => {
  process.stdout.write(text, (cause) => {
    resume(!cause || (cause as NodeJS.ErrnoException).code === "EPIPE" ? Effect.void : Effect.die(cause));
  });
});

const main: Effect.Effect<number, Refused> = Effect.gen(function* () {
  const question = askedOf(process.argv.slice(2));
  if (question.kind === "help") {
    yield* printText(yield* usageOf(question));
    return 0;
  }
  if (question.kind === "version") {
    yield* printText(`${yield* Effect.promise(versionOf)}\n`);
    return 0;
  }
  const asked = yield* words;
  const cannot = (yield* Effect.promise(() => import("./processes.ts"))).unsupported();
  if (cannot !== undefined) return yield* Effect.fail(new Refused(cannot));
  if (asked.verb === "drive") {
    const { driveRun } = yield* Effect.promise(() => import("./driver.ts"));
    yield* driveRun(asked.given.run ?? "");
    return 0;
  }
  if (asked.verb === "tick") {
    const { tick } = yield* Effect.promise(() => import("./driver.ts"));
    const said = yield* tick;
    yield* print(said);
    return said.refused === undefined ? 0 : 4;
  }
  const owner = asked.given.owner ?? (yield* sessionThatAsks());
  if (asked.verb === "inbox") {
    const { inbox } = yield* Effect.promise(() => import("./news.ts"));
    if (owner === undefined) return yield* Effect.fail(new Refused("no session asks: --owner <harness>:<id> names one"));
    yield* inbox(owner, callOf, print);
    return 0;
  }
  const request = asked.verb === "ask" ? yield* requestIn(yield* textIn("-")) : yield* requestOf(asked);
  if (asked.verb === "harnesses" && asked.given.add !== undefined) {
    const { addHarness } = yield* Effect.promise(() => import("./harnesses.ts"));
    const added = yield* addHarness(asked.given.add, process.cwd());
    const { perform } = yield* Effect.promise(() => import("./verbs.ts"));
    const { said, code } = yield* perform(request, { owner, approve: undefined });
    yield* print({ added, ...(isObject(said) ? said : {}) });
    return code;
  }
  const { perform } = yield* Effect.promise(() => import("./verbs.ts"));
  const { said, code } = yield* perform(request, { owner, approve: asked.given.approve?.split(",") });
  yield* print(said);
  return code;
});

const howTo = ({ type, more }: Refused): object => type !== NEEDED ? {}
  : { toAllow: `--approve ${(more["commands"] as readonly { readonly approve: string }[]).map(({ approve }) => approve).join(",")}` };

/** `drive` is weef's own: its refusal is one line on stderr, the log that the driver reads. Every other refusal is JSON on stdout. */
const refused = (no: Refused): Effect.Effect<number> => Effect.andThen(
  process.argv[2] === "drive"
    ? Effect.sync(() => { process.stderr.write(`weef: ${no.message}\n`); })
    : print({ refused: no.said, ...howTo(no) }),
  Effect.succeed(no.code));

/** The exit code of a command that is through: its answer, or its refusal on the way out. Anything else is a fault of weef and keeps its stack. */
const ended = async <A>(done: Exit.Exit<A, Refused>): Promise<number> => {
  if (Exit.isSuccess(done)) return typeof done.value === "number" ? done.value : 0;
  // A refusal is the same whether it was raised or came out of a promise.
  const thrown: unknown = Cause.squash(done.cause);
  if (thrown instanceof Refused) return await Effect.runPromise(refused(thrown));
  process.stderr.write(`${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}\n`);
  return 1;
};

// The server starts only when no help or version was asked for, and only once its words are its own.
const asks = askedOf(process.argv.slice(2));
// `print` hears of the same error.
process.stdout.on("error", () => {});
if (process.argv[2] === "mcp" && asks.kind === "words") {
  const done = await Effect.runPromiseExit(words);
  if (Exit.isFailure(done)) process.exit(await ended(done));
  await (await import("./mcp.ts")).serve();
} else {
  process.exit(await ended(await Effect.runPromiseExit(main)));
}
