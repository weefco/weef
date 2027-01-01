// A saved graph with its values and the same graph with the choice made and the values written in by hand are
// accepted, refused, warned of and launched alike, once the choice was filled after `where` and `by`.
// Seeded graphs from gen.ts, an oracle that writes the values in itself, and a missing value that names its key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { corpusEnv } from "./recorded/corpus-env.ts";
import { open, want } from "../src/index.ts";
import { gauntletCase, rng, type Rng } from "./support/gen.ts";
import { NO_FILES } from "./support/simulate.ts";
import { SHAPES } from "../src/grammar/types.ts";

const CASES = process.env["GAUNTLET_DEEP"] === "1" ? 4000 : 96;
const SEED = 20261231;
const KEYS = ["ALPHA", "beta_2", "C3", "topic", "item_7", "Word", "K1", "zz9", "N_4", "gamma", "x", "ID"] as const;
const SUFFIXES = ["", " two words", "; semi", " 'one'", ' "two"'] as const;
/** What a person may ask or say. Where a text goes to an agent, a person or an echo it is data, whatever it looks like. */
const ANYTHING = [" why does {run.*} fail?", "{run.", " {run.beta_2}", " {x} }{", "\n{run.a b}\n", ' "{run.}" \'{\''] as const;

/** Values and words that begin alike, one in the middle of another too, so that two contexts often do so only with their values. */
const ALIKE = ["rain", "rainbow", "rain-soaked", "rain falls", "rain.", "1", "12", "1.2", "e", "e\u0301", "e\u0301te", "\u96e8", "\u96e8\u5929", "\u{1d49c}\u{1d49c}"] as const;

type JsonObject = { [key: string]: unknown };

const ref = (key: string): string => `{run.${key}}`;
const REF = /\{run\.([^{}]*)\}/gu;
const isObj = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** The oracle: replace every reference a launch fills with its value, leaving the rest as written. */
function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(REF, (whole, key: string) => Object.hasOwn(values, key) ? values[key] as string : whole);
}

/** The twin has no reference in a text by hand, which would be the author's: it is launched with another word there. */
const spelled = (value: string): string => value.replaceAll("{run.", "{said.");
const asSaid = (launch: string): string => launch.replaceAll("{said.", "{run.");

/** The places a saved graph fills: the render surface every launch fills, and the literal places only it fills. */
function fillNode(node: JsonObject, values: Readonly<Record<string, string>>, saved: boolean): void {
  for (const key of ["goal", "context", "question"]) {
    if (typeof node[key] === "string") node[key] = fill(node[key] as string, values);
  }
  const fanout = node["fanout"];
  if (isObj(fanout) && typeof fanout["goal"] === "string") fanout["goal"] = fill(fanout["goal"] as string, values);
  if (!saved) return;
  if (node["type"] === "echo" && typeof node["output"] === "string") node["output"] = fill(node["output"] as string, values);
  if (Array.isArray(node["options"])) node["options"] = (node["options"] as unknown[]).map((one) => typeof one === "string" ? fill(one, values) : one);
  if (typeof node["default_option"] === "string") node["default_option"] = fill(node["default_option"], values);
  const { wait, bead_close: close } = node;
  if (isObj(wait) && Array.isArray(wait["until_argv"])) wait["until_argv"] = (wait["until_argv"] as string[]).map((one) => fill(one, values));
  if (isObj(close)) node["bead_close"] = Object.fromEntries(Object.entries(close).map(([key, text]) => [key, fill(String(text), values)]));
}

/** What an agent reads: the shared context once, in front of its own unless that begins with it as the two come out. Up to the next space
 *  there may only be punctuation behind it then, but for a shared context without a value in it. */
function told(shared: string, own: string, values: Readonly<Record<string, string>>): string {
  const all = fill(shared, values);
  const mine = fill(own, values);
  const [rest = ""] = mine.slice(all.length).split(/\s/u);
  const isWhole = mine.startsWith(all) && (all.trimEnd() !== all || [...rest].every((letter) => /\p{P}/u.test(letter)));
  return (all === shared && own.startsWith(shared)) || isWhole ? mine : `${all}\n\n${mine}`;
}

/** The same graph with the choice made and the values written in. An agent with a context of its own has all in it that it is told. */
function twinOf(graph: JsonObject, given: Readonly<Record<string, string>>, saved: (id: unknown) => boolean): JsonObject {
  const values = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, spelled(value)]));
  const { params: _choice, ...out } = structuredClone(graph);
  out["nodes"] = (out["nodes"] as JsonObject[]).filter((node) => node["where"] === undefined).map(({ by, ...node }) => ({ ...node, ...(isObj(by) ? (by as { size: { s: JsonObject } }).size.s : {}) }));
  const shared = (out["defaults"] as { readonly context: string }).context;
  for (const node of out["nodes"] as JsonObject[]) {
    const own = node["context"];
    fillNode(node, values, saved(node["id"]));
    if (node["type"] === "agent" && typeof own === "string") node["context"] = told(shared, own, values);
  }
  out["defaults"] = { context: fill(shared, values) };
  return out as JsonObject;
}

type Filled = { readonly key: string; readonly field: string };

/** Injects seeded references into the places a saved graph fills, and returns the values and the placements. */
function makeCase(seed: number, at: number): { readonly graph: JsonObject; readonly values: Readonly<Record<string, string>>; readonly placed: readonly Filled[]; readonly missingKey: string } {
  const graph = structuredClone(gauntletCase(seed, 5 + (seed % 4)).graph) as JsonObject;
  const r: Rng = rng((seed ^ 0x5f37_59df) >>> 0);
  let next = 0;
  const take = (): string => {
    const key = `${KEYS[next % KEYS.length] as string}${String(next)}`;
    next += 1;
    return key;
  };
  const values: Record<string, string> = {};
  const placed: Filled[] = [];
  const put = (key: string, value: string, field: string): string => {
    values[key] = value;
    placed.push({ key, field });
    return ref(key);
  };
  const free = (role: string): string => `v${String(at)}-${role}${r.pick(SUFFIXES)}`;
  const anything = (role: string): string => `${free(role)}${r.chance(0.3) ? r.pick(ANYTHING) : ""}`;
  for (const node of graph["nodes"] as JsonObject[]) {
    const kind = node["type"];
    // It is refused whatever else is so, and which of two reasons is said first may differ.
    delete node["rework"];
    // A goal beside a fan-out is asked for braces, as the goal of the fan-out is.
    if (typeof node["goal"] === "string") node["goal"] = `${node["goal"] as string} ${put(take(), isObj(node["fanout"]) ? free("goal") : anything("goal"), "goal")}`;
    if ((kind === "agent" || kind === "gate") && r.chance(0.4)) node["context"] = `ctx ${put(take(), anything("ctx"), "context")}`;
    if (typeof node["question"] === "string") node["question"] = `${node["question"] as string} ${put(take(), anything("question"), "question")}?`;
    const fanout = node["fanout"];
    if (isObj(fanout) && typeof fanout["goal"] === "string") fanout["goal"] = `${fanout["goal"] as string} ${put(take(), free("fanout"), "fanout.goal")}`;
    if (kind === "echo" && r.chance(0.7)) node["output"] = `said ${put(take(), anything("echo"), "output")}`;
    if (Array.isArray(node["options"]) && r.chance(0.7)) {
      const options = node["options"] as unknown[];
      const key = take();
      const value = anything("option");
      const first = `pick ${put(key, value, "options[0]")}`;
      node["options"] = [first, ...options.slice(1)];
      // A default that is an option as it is written, or only once the value is in its place.
      if (node["wait"] === undefined) node["default_option"] = r.pick([first, options[1], ...(value.includes("{run.") ? [] : [`pick ${value}`])]);
    }
  }
  const nodes = graph["nodes"] as JsonObject[];
  const alike: Rng = rng((seed ^ 0x1b87_3593) >>> 0);
  const [one, two] = [take(), take()];
  const same = alike.pick(ALIKE);
  const both: Readonly<Record<string, string>> = { [one]: same, [two]: alike.chance(0.5) ? same : alike.pick(ALIKE) };
  const word = (): string => alike.pick([ref(one), ref(two), alike.pick(ALIKE)]);
  const text = (): string => `${word()}${alike.pick(["", "", " ", ". ", "\n\n"])}${alike.pick(["", word()])}`;
  const shared = text();
  graph["defaults"] = { context: shared };
  for (const node of nodes) if (node["type"] === "agent" && node["context"] === undefined) {
    const own = alike.pick([undefined, text(), shared, `${shared}${text()}`, `${fill(shared, both)}${alike.pick(["", " ", "s", "\u0301"])}${text()}`]);
    if (own !== undefined) node["context"] = own;
  }
  for (const [key, value] of Object.entries(both)) if (JSON.stringify(graph).includes(ref(key))) put(key, value, "context");
  // Only a saved graph has these filled.
  if (at % 2 === 1) return { graph, values, placed, missingKey: r.pick(placed).key };
  const spot = String(nodes[0]?.["id"]);
  const wait = { every_s: 1, timeout_s: 9, until_argv: [put(take(), "test", "until_argv[0]"), "-f", put(take(), free("argv"), "until_argv[2]")] };
  nodes.push({ id: "checks", type: "gate", after: [spot], wait });
  nodes.push({ id: "closes", type: "agent", goal: "close", bead_close: { store: put(take(), "/tmp/store", "bead_close.store"), id: put(take(), at % 8 === 0 ? "no id" : "b-1", "bead_close.id"), actor: put(take(), free("actor"), "bead_close.actor") } });
  return { graph, values, placed, missingKey: r.pick(placed).key };
}

/** The same case behind a choice: a step that `where` takes away, whose value nobody gives, and the texts, the shape and the
 *  default that `by` brings in. */
function chosen(made: ReturnType<typeof makeCase>, r: Rng): ReturnType<typeof makeCase> {
  const { context: shared } = made.graph["defaults"] as { readonly context: string };
  const nodes = [...made.graph["nodes"] as JsonObject[],
    { id: "gone", type: "gate", wait: { every_s: 1, timeout_s: 9, until_argv: ["/bin/test", "{run.nobody}"] }, where: { param: "size", in: ["l"] } },
    { id: "patched", type: "echo", output: "plain", by: { size: { s: { output: "colour {run.colour}" } } } },
    { id: "shaped", type: "agent", goal: "go", shape: r.pick(SHAPES), by: { size: { s: { shape: r.pick(SHAPES), ...(r.chance(0.5) ? { context: `${r.pick(["in", shared])} {run.colour}` } : {}) }, l: { shape: "build" } } } },
    { id: "asks", type: "gate", question: "which?", options: ["none"], by: { size: { s: { options: ["take {run.colour}", "no"], default_option: "take {run.colour}" } } } }];
  const values = { ...made.values, colour: `blue${r.pick(ANYTHING)}` };
  const params = { size: { kind: "tune", domain: ["s", "l"], default: "s" }, nobody: { kind: "pin" }, ...Object.fromEntries(Object.keys(values).map((key) => [key, { kind: "pin" }])) };
  return { ...made, graph: { ...made.graph, params, nodes }, values };
}

const env = { ...corpusEnv({ pathDirs: ["/usr/bin", "/bin"] }), serves: { bead_close: true } as const };
const host = { nowMs: 0, draw: () => 0, files: NO_FILES };
const model = { provider: "test", modelId: "test" };
const opening = (args: Record<string, unknown>) => ({ env, model, runDir: "/tmp/weef-prop-run-values", args });

function launched(graph: unknown, args: Record<string, unknown>): string {
  const done = open(graph, opening(args), host);
  if ("refused" in done) return `refused ${done.refused.errorType}: ${done.refused.error}`;
  // A run keeps the shared context as it was written.
  const { launch } = done.run;
  return JSON.stringify({ launch: { ...launch, graph: { ...launch.graph, defaults: undefined } }, warnings: done.warnings, prompts: want(done.run).prompts.length });
}

const contextsIn = ({ nodes, defaults }: JsonObject): readonly string[] =>
  (nodes as readonly JsonObject[]).flatMap(({ type, context = (defaults as JsonObject | undefined)?.["context"] }) => type === "agent" ? [spelled(String(context))] : []);

test("a saved graph with its values and the same graph written out by hand are accepted, refused, warned of and launched alike", () => {
  let accepted = 0;
  for (let at = 0; at < CASES; at += 1) {
    const seed = (SEED + at * 7919) >>> 0;
    const plain = makeCase(seed, at);
    const made = at % 2 === 1 ? chosen(plain, rng(seed)) : plain;
    const where = `case ${String(at)}`;

    // A graph file fills only the render surface; its echo output and gate options stay as written.
    if (at % 2 === 1) assert.equal(launched(plain.graph, { runContext: plain.values }), asSaid(launched(twinOf(plain.graph, plain.values, () => false), {})),
      `${where}: a graph file differs from its render-filled twin`);

    // A saved graph fills its echo output and gate options besides, after the choice.
    const fromSaved = launched(made.graph, { runContext: made.values, everyText: true });
    assert.equal(fromSaved, asSaid(launched(twinOf(made.graph, made.values, () => true), { everyText: true })),
      `${where}: a saved graph differs from its hand-filled twin`);
    if (!fromSaved.startsWith("refused")) {
      accepted += 1;
      const toldBy = (said: string): readonly string[] => contextsIn((JSON.parse(said) as { readonly launch: { readonly graph: JsonObject } }).launch.graph);
      const byHand = (values: Readonly<Record<string, string>>): readonly string[] => contextsIn(twinOf(made.graph, values, () => true));
      assert.deepEqual(toldBy(fromSaved), byHand(made.values), `${where}: what each agent is told`);

      // The same where the graph brings some of the values, and a check that makes up the others: those decide nothing.
      const half = rng(seed ^ 0x2545_f491);
      const own = Object.fromEntries(Object.entries(made.values).filter(() => half.chance(0.5)));
      const others = Object.fromEntries(Object.entries(made.values).filter(([key]) => !Object.hasOwn(own, key)));
      const { params } = made.graph;
      const contract = isObj(params) ? { params: { ...params, ...Object.fromEntries(Object.entries(own).map(([key, value]) => [key, { kind: "tune", domain: [value], default: value }])) } }
        : { run_context: { defaults: { ...Object.fromEntries(Object.keys(others).map((key) => [key, "overruled"])), ...own } } };
      const args = { runContext: others, everyText: true };
      assert.equal(launched({ ...made.graph, ...contract }, args), fromSaved, `${where}: with values of its own, the graph starts otherwise`);
      const checked = launched({ ...made.graph, ...contract }, { ...args, guessedKeys: Object.keys(others) });
      if (!checked.startsWith("refused")) assert.deepEqual(toldBy(checked), byHand(own), `${where}: what each agent is told in a check`);

      // A text for the first agents comes behind it.
      const seeded = launched(twinOf(made.graph, made.values, () => true), { runContext: "Hurry.", everyText: true });
      if (!seeded.startsWith("refused")) assert.deepEqual(toldBy(seeded).map((one) => one.replace(/\n\nHurry\.$/u, "")), byHand(made.values), `${where}: what each agent is told with a text for the first`);
    }

    // A graph file around a saved one: a gate of its own keeps what it offers as it is written, and says so.
    const own = { id: "own", type: "gate", question: "ship {run.own}?", options: ["ship {run.own}", "no"], default_option: "ship {run.own}" };
    const theirs = (made.graph["nodes"] as JsonObject[]).map((node) => String(node["id"]));
    const around: JsonObject = { ...made.graph, nodes: [own, ...made.graph["nodes"] as JsonObject[]], ...(isObj(made.graph["params"]) ? { params: { ...made.graph["params"], own: { kind: "pin" } } } : {}) };
    const values = { ...made.values, own: `9${ANYTHING[at % ANYTHING.length] as string}` };
    const fromFile = launched(around, { runContext: values, everyText: theirs });
    assert.equal(fromFile, asSaid(launched(twinOf(around, values, (id) => id !== "own"), { everyText: theirs })), `${where}: a graph file around a saved graph differs from its twin`);
    if (!fromFile.startsWith("refused")) {
      const { warnings } = JSON.parse(fromFile) as { readonly warnings: readonly { readonly field?: string; readonly msg?: string }[] };
      assert.deepEqual(warnings.filter(({ field }) => field === "run_ref").map(({ msg }) => msg?.slice(0, msg.indexOf(": "))),
        ["a {run.KEY} stays as it is written in own.options[0] ({run.own}), own.default_option ({run.own})"], where);
    }

    // A value that is not supplied is refused by its key.
    const short: Record<string, string> = { ...made.values };
    delete short[made.missingKey];
    const refused = open(made.graph, opening({ runContext: short, everyText: true }), host);
    assert.ok("refused" in refused, `${where}: a saved graph with no value for ${made.missingKey} was taken`);
    assert.ok(fromSaved === `refused ${refused.refused.errorType}: ${refused.refused.error}` || refused.refused.error.includes(made.missingKey), `${where}: the refusal does not name ${made.missingKey}: ${refused.refused.error}`);
  }
  assert.ok(accepted * 2 > CASES, `only ${String(accepted)} of ${String(CASES)} generated graphs were accepted, so the equality is mostly about refusals`);
});

test("a check of a saved graph that nobody gave values to calls good what a launch takes, also where a default holds the `{run.KEY}` of a key without a value", () => {
  let brought = 0;
  for (let at = 0; at < CASES; at += 1) {
    const seed = (SEED + at * 7919) >>> 0;
    const r = rng((seed ^ 0x2c1b_3c6d) >>> 0);
    const plain = makeCase(seed, at);
    const { graph: drawn, values } = at % 4 === 1 ? chosen(plain, r) : plain;
    const keys = Object.keys(values);
    // Two references in one text, of which a default may bring another and a launch give the other.
    const said = keys.filter((key) => !values[key]?.includes("{run."));
    if (said.length === 0) continue;
    const graph = { ...drawn, nodes: [...drawn["nodes"] as JsonObject[], { id: "two", type: "gate", wait: { every_s: 1, timeout_s: 9, until_argv: ["/bin/test", `${ref(r.pick(said))}${ref(r.pick(said))}`] } }] };
    const defaults = Object.fromEntries(keys.filter(() => r.chance(0.15)).map((key) => [key, r.pick([`${ref(r.pick(keys))}/report.md`, ref(r.pick(keys)), "plain"])]));
    const open = keys.filter((key) => !Object.hasOwn(defaults, key));
    const params = drawn["params"] as JsonObject | undefined;
    const contract = params === undefined ? { run_context: { required: open, defaults } }
      : { params: { ...params, ...Object.fromEntries(Object.entries(defaults).map(([key, text]) => [key, { kind: "tune", domain: [text], default: text }])) } };
    const checked = launched({ ...graph, ...contract }, { runContext: { ...Object.fromEntries(open.map((key) => [key, key])), ...(params === undefined ? {} : { nobody: "nobody" }) }, everyText: true, guessedKeys: [...open, "nobody"] });
    const given = launched({ ...graph, ...contract }, { runContext: Object.fromEntries(open.map((key) => [key, values[key] === "no id" ? "b-1" : values[key]])), everyText: true });
    assert.equal(checked.startsWith("refused"), given.startsWith("refused"), `case ${String(at)}: the check says ${checked}\nand a launch with every value ${given}`);
    if (/^refused (?:unbound_run_ref|graph_invalid: .*(?:bead_close\.\w+ references|default_option))/u.test(given)) brought += 1;
  }
  assert.ok(brought * 12 > CASES, `a default brought a reference where none may stand in only ${String(brought)} of ${String(CASES)} graphs`);
});

test("a check that nobody gave values to refuses a program or a script exactly where no value could make it start", () => {
  // Every file is there, so that only the path is judged.
  const everywhere = { isResidentFile: () => true, isProgram: () => true, realpath: (path: string) => path, isLinkedWorktree: () => false };
  const rooted = { ...opening({}), env: { ...env, ...corpusEnv({ argvStableRoots: ["/home/u/tools", "/srv/cache"] }), residency: everywhere } };
  const before = ["", "/", "/us", "/opt", "/opt/", "/opt/ca", "/opt/cache/", "/home/u/", "/home/x/", "tools/", "l", "$HOME/", "~/", "{"];
  const after = ["", ".sh", "/x.sh", "/scratch/x.sh", "$X", "}", "/{run.b}"];
  const values = ["x", "/x", "/usr/bin/x", "r/bin/x", "che/x", "tools/x"];
  const tally = { good: 0, refused: 0 };
  const said = (until_argv: readonly string[], args: object, contract: object = {}): string | undefined => {
    const nodes = [{ id: "g", type: "gate", wait: { every_s: 1, timeout_s: 9, until_argv } }, { id: "e", type: "echo", output: "{run.a} {run.b}" }];
    const done = open({ name: "paths", ...contract, nodes }, { ...rooted, args: { everyText: true, ...args } }, host);
    return "refused" in done ? done.refused.error : undefined;
  };
  const unsaid = { runContext: { a: "a", b: "b" }, guessedKeys: ["a", "b"] };
  for (const argv of [(text: string) => [text], (text: string) => ["/bin/sh", text], (text: string) => ["/usr/bin/env", "A={run.b}", text]]) {
    for (const [head, rest] of before.flatMap((head) => after.map((tail) => [head, `{run.a}${tail}`] as const))) {
      const text = `${head}${rest}`;
      const checked = said(argv(text), unsaid);
      const starts = values.filter((a) => {
        const given = { runContext: { a, b: "x" } };
        const byHand = said(argv(fill(text, given.runContext)), given);
        assert.equal(said(argv(text), given) === undefined, byHand === undefined, `${JSON.stringify(argv(text))} with ${a}: by hand ${String(byHand)}`);
        return byHand === undefined;
      });
      assert.equal(checked === undefined, starts.length > 0, `${JSON.stringify(argv(text))}: the check says ${String(checked)}, and it starts with ${JSON.stringify(starts)}`);
      if (checked !== undefined) assert.ok(checked.includes(JSON.stringify(text)), `${text} is not named as it is written: ${checked}`);
      tally[checked === undefined ? "good" : "refused"] += 1;
      // What a default brings in before the value is judged like what the author wrote there.
      if (head === "") continue;
      const brought = said(argv(`{run.c}${rest}`), unsaid, { run_context: { required: ["a", "b"], defaults: { c: head } } });
      assert.equal(brought === undefined, checked === undefined, `${JSON.stringify(argv(text))}, its beginning out of a default: the check says ${String(brought)}`);
    }
  }
  // No program may sit under such a folder, but where it is that of a declared root.
  for (const args of [unsaid, { runContext: { a: "/srv", b: "x" } }]) assert.equal(said(["{run.a}/cache/x.sh"], args), undefined);

  // What is judged is the graph that was chosen, and that before it is asked for a value.
  const wait = { every_s: 1, timeout_s: 9, until_argv: ["/opt/cache/{run.size}"] };
  for (const gate of [{ id: "g", type: "gate", wait, where: { param: "size", in: ["l"] } }, { id: "g", type: "gate", wait, by: { size: { s: { wait: { ...wait, until_argv: ["/bin/ls"] } } } } }]) {
    const graph = { name: "chosen", params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, pin: { kind: "pin" } }, nodes: [{ id: "e", type: "echo", output: "{run.pin}" }, gate] };
    const opened = (runContext: Record<string, string>): object => open(graph, { ...rooted, args: { everyText: true, runContext } }, host);
    assert.ok("run" in opened({ pin: "x" }), JSON.stringify(gate));
    assert.match(JSON.stringify(opened({ size: "l" })), /argv\[0\] .{1,3}\/opt\/cache\/\{run\.size\}.{1,3} is not resident/u);
  }
  assert.ok(tally.good > 60 && tally.refused > 60, JSON.stringify(tally));
});

test("a saved graph is filled after where and by chose the steps and their texts", () => {
  const painted = {
    name: "painted",
    params: { size: { kind: "tune", domain: ["small", "big"], default: "small" }, colour: { kind: "tune", domain: ["red", "blue"] } },
    nodes: [
      { id: "says", type: "echo", output: "plain", by: { size: { small: { output: "colour {run.colour}" } } } },
      { id: "one", type: "agent", goal: "read", where: { param: "colour", in: ["red"] } },
    ],
  };
  const opened = open(painted, opening({ runContext: { colour: "blue" }, everyText: true }), host);
  assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
  const nodes = opened.run.launch.graph["nodes"] as JsonObject[];
  assert.deepEqual(nodes.map((node) => node["id"]), ["says"]);
  assert.equal(nodes[0]?.["output"], "colour blue");
});

test("a check that where drops warns of nothing, and other warnings of what is left stay", () => {
  const graph = {
    name: "drop",
    params: { size: { kind: "tune", domain: ["small", "big"], default: "small" }, prog: { kind: "tune", domain: ["/bin/true"], default: "/bin/true" } },
    nodes: [
      { id: "a", type: "agent", goal: "use {run.prog}", fanout: { goal: "do {item}", items: ["x", "y"], quorum: 1 } },
      { id: "dropped", type: "gate", after: ["a"], wait: { every_s: 1, timeout_s: 10, until_argv: ["{run.prog}"] }, where: { param: "size", in: ["big"] } },
    ],
  };
  const opened = open(graph, opening({}), host);
  assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
  const words = opened.warnings.map((row) => typeof row === "string" ? row : `${row.node}: ${row.field}: ${row.msg}`);
  assert.equal(words.some((line) => line.includes("dropped")), false, JSON.stringify(words));
  assert.equal(words.some((line) => line.includes("fanout.quorum")), true, JSON.stringify(words));
});

test("a graph file keeps its echo output as written and refuses a check argv it does not fill", () => {
  const echo = { name: "echo", nodes: [{ id: "e", type: "echo", output: "said {run.x}" }] };
  const opened = open(echo, opening({ runContext: { x: "v" } }), host);
  assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
  assert.equal((opened.run.launch.graph["nodes"] as JsonObject[])[0]?.["output"], "said {run.x}");
  const saved = open(echo, opening({ runContext: { x: "v" }, everyText: true }), host);
  assert.ok("run" in saved, "refused" in saved ? saved.refused.error : "");
  assert.equal((saved.run.launch.graph["nodes"] as JsonObject[])[0]?.["output"], "said v");

  const gate = { name: "argv", nodes: [{ id: "g", type: "gate", wait: { every_s: 1, timeout_s: 10, until_argv: ["/bin/test", "-f", "{run.x}"] } }] };
  const refused = open(gate, opening({ runContext: { x: "/tmp/x" } }), host);
  assert.ok("refused" in refused, "a graph file filled a check's argv");
  assert.equal(refused.refused.errorType, "unbound_run_ref");
  assert.match(refused.refused.error, /write the value into the argv element literally \(or hand it to the probe through a file\)/u);
  const filled = open(gate, opening({ runContext: { x: "/tmp/x" }, everyText: true }), host);
  assert.ok("run" in filled, "refused" in filled ? filled.refused.error : "");
  const wait = ((filled.run.launch.graph["nodes"] as JsonObject[])[0]?.["wait"] ?? {}) as JsonObject;
  assert.deepEqual(wait["until_argv"], ["/bin/test", "-f", "/tmp/x"]);
});

test("a graph that includes a saved graph fills the saved steps only, and leaves its own steps as written", () => {
  const graph = {
    name: "mixed",
    params: { x: { kind: "pin" } },
    nodes: [
      { id: "own", type: "echo", output: "own {run.x}" },
      { id: "sub__e", type: "echo", after: ["own"], output: "said {run.x}" },
    ],
  };
  const opened = open(graph, opening({ runContext: { x: "v" }, everyText: ["sub__e"] }), host);
  assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
  const nodes = opened.run.launch.graph["nodes"] as JsonObject[];
  assert.equal(nodes.find((node) => node["id"] === "own")?.["output"], "own {run.x}");
  assert.equal(nodes.find((node) => node["id"] === "sub__e")?.["output"], "said v");
});

test("a context that only seems to begin with the shared one, once the values are in, has that in front", () => {
  for (const [shared, own, value, isBoth] of [
    ["Be brief", "{run.it}", "Be briefer than that.", true],
    ["Ask {run.it}", "Ask Ann-Marie first.", "Ann", true],
    ["Use node {run.it}.", "Use node 1.2 only.", "1", true],
    ["All on {run.it}", "All on rain. Be loud.", "rain", false],
  ] as const) {
    const graph = { name: "alike", defaults: { context: shared }, nodes: [{ id: "a", type: "agent", goal: "go", context: own }] };
    const opened = open(graph, opening({ runContext: { it: value } }), host);
    assert.ok("run" in opened, "refused" in opened ? opened.refused.error : "");
    const [all, mine] = [shared, own].map((text) => fill(text, { it: value }));
    assert.deepEqual(contextsIn(opened.run.launch.graph as JsonObject), [isBoth ? `${String(all)}\n\n${String(mine)}` : mine]);
  }
});
