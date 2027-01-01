// An amendment changes what its author changed and nothing else, also where the steps share a context with a `{run.KEY}` in it: for
// each graph, its values and a patch of some steps, `changed` has those steps alone, and a finished step runs again only when it is
// one of them or stands behind one. Neither a patch nor a save puts the shared context in front of a step that has it.
import assert from "node:assert/strict";
import test from "node:test";
import { gauntletCase, rng, type Rng } from "../../core/test/support/gen.ts";
import { agent, box } from "./support/box.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? 60 : 10));

type Step = { readonly id: string; readonly [key: string]: unknown };
type Values = Readonly<Record<string, string>>;
type Box = ReturnType<typeof box>;

const SHARED = "All on {run.TOPIC}.";
const HOLD = { id: "hold", type: "gate", question: "Go on?", options: ["yes"] };

/** The graph of a run as it is saved, and the context of each step in it that has one. */
async function keptOf(at: Box, run: string): Promise<{ readonly graph: object; readonly contexts: Readonly<Record<string, unknown>> }> {
  await at.ok("save", "kept", "--run", run);
  const { graph } = await at.ok("library", "kept");
  return { graph, contexts: Object.fromEntries((graph.nodes as readonly Step[]).flatMap(({ id, context }) => context === undefined ? [] : [[id, context]])) };
}
const promptsOf = (at: Box, run: string, step: string): readonly string[] => at.calls().filter((call) => call.run === run && call.key.startsWith(`${step}#`)).map(({ prompt }) => prompt);
const timesIn = (text: string | undefined, part: string): number => (text ?? "").split(part).length - 1;

test("a patch of one step starts that step alone again, and no step is told the shared context twice", async () => {
  const at = box();
  const file = at.graph([agent("plan"), agent("publish", { after: ["plan"], context: "Be brief." })], { defaults: { context: SHARED }, run_context: { defaults: { TOPIC: "fog" } } });
  const { run } = await at.ok("run", file, "--values", '{"TOPIC":"rain"}');
  await at.ok("wait", run);
  const patches = [{ goal: "Publish now." }, { context: "Be {run.TOPIC}." }, { context: `${SHARED} Be loud.` }, { context: null }];
  const told = ["All on rain.\n\nBe brief.", "All on rain.\n\nBe rain.", "All on rain. Be loud.", "All on rain."];
  for (const [nth, publish] of patches.entries()) {
    const done = await at.ok("amend", run, "--patch", JSON.stringify({ nodes: { publish } }));
    assert.deepEqual([done.changed, done.again, done.changedFields], [["publish"], ["publish"], [{ step: "publish", fields: Object.keys(publish) }]]);
    await at.ok("wait", run);
    const prompt = promptsOf(at, run, "publish").at(-1);
    assert.ok(prompt?.includes(told[nth] ?? ""), prompt);
    assert.equal(timesIn(prompt, "All on "), 1, prompt);
  }
  assert.equal(promptsOf(at, run, "plan").length, 1, "a finished step that nobody changed ran again");
});

test("a graph saved from a run has the value of that run in its shared context, as in its steps", async () => {
  const at = box();
  const file = at.graph([agent("plan"), agent("publish", { after: ["plan"], goal: "Publish on {run.TOPIC}." })], { defaults: { context: SHARED, reasoning: "low" }, run_context: { defaults: { TOPIC: "fog" } } });
  const { run } = await at.ok("run", file, "--values", '{"TOPIC":"rain"}');
  await at.ok("wait", run);
  await at.ok("save", "kept", "--run", run);
  assert.deepEqual((await at.ok("library", "kept")).graph.defaults, { context: "All on rain.", reasoning: "low" });
  for (const more of [[], ["--values", '{"TOPIC":"snow"}']]) {
    const again = String((await at.ok("run", "--from", "kept", ...more)).run);
    await at.ok("wait", again);
    for (const step of ["plan", "publish"]) {
      const [prompt] = promptsOf(at, again, step);
      assert.deepEqual([timesIn(prompt, "All on rain."), timesIn(prompt, "All on "), timesIn(prompt, "snow")], [1, 1, 0], prompt);
    }
  }
});

test("a run whose steps have the shared context twice, as an older weef left them after a patch, keeps it so", async () => {
  const at = box();
  const twice = { context: `${SHARED}\n\n${SHARED}` };
  const file = at.graph([HOLD, agent("plan", { after: ["hold"], ...twice }), agent("publish", { after: ["plan"], ...twice })], { defaults: { context: SHARED } });
  const { run } = await at.ok("run", file, "--values", '{"TOPIC":"rain"}');
  for (const goal of ["Publish now.", "Publish at once."]) assert.deepEqual((await at.ok("amend", run, "--patch", JSON.stringify({ nodes: { publish: { goal } } }))).changed, ["publish"]);
  const both = "All on rain.\n\nAll on rain.";
  assert.deepEqual((await keptOf(at, run)).contexts, { plan: both, publish: both });
  await at.ok("stop", run);
});

test("a step is told the shared context also where its own goes on with it as a longer word, and a patch of another step leaves it as it is", async () => {
  const at = box();
  const file = at.graph([HOLD, agent("plan", { after: ["hold"], context: "Ticket {run.N}b is mine." }), agent("publish", { after: ["plan"] })], { defaults: { context: "Ticket {run.N}" } });
  const { run } = await at.ok("run", file, "--values", '{"N":"1"}');
  for (const publish of [{ goal: "Publish now." }, { context: "Ticket 12 is related." }]) assert.deepEqual((await at.ok("amend", run, "--patch", JSON.stringify({ nodes: { publish } }))).changed, ["publish"]);
  assert.deepEqual((await keptOf(at, run)).contexts, { plan: "Ticket 1\n\nTicket 1b is mine.", publish: "Ticket 1\n\nTicket 12 is related." });
  await at.ok("stop", run);
});

test("a patch changes its step alone after a whole graph that brought a value of its own", async () => {
  const at = box();
  const nodes = [HOLD, agent("plan", { after: ["hold"] }), agent("publish", { after: ["plan"] })];
  const run = await at.start(nodes);
  await at.ok("amend", run, "--graph", at.graph(nodes, { defaults: { context: SHARED }, run_context: { defaults: { TOPIC: "rain" } } }));
  const publish = { goal: "Publish now.", context: `${SHARED} Be loud.` };
  assert.deepEqual((await at.ok("amend", run, "--patch", JSON.stringify({ nodes: { publish } }))).changed, ["publish"]);
  assert.deepEqual((await keptOf(at, run)).contexts, { plan: "All on rain.", publish: "All on rain. Be loud." });
  assert.deepEqual((await at.ok("library", "kept")).graph.defaults, { context: "All on rain." });
  await at.ok("stop", run);
});

test("a value with a {run.KEY} in it stays as it was given in the context of a patch, without a shared context and after one that has no value in it", async () => {
  for (const more of [{}, { defaults: { context: "Be brief." } }]) {
    const at = box();
    const file = at.graph([HOLD, agent("plan", { after: ["hold"] })], more);
    const { run } = await at.ok("run", file, "--values", '{"TOPIC":"the {run.X} key"}');
    await at.ok("amend", run, "--patch", JSON.stringify({ nodes: { plan: { context: "Be brief. On {run.TOPIC}." } } }));
    assert.deepEqual((await keptOf(at, run)).contexts, { plan: "Be brief. On the {run.X} key." });
    await at.ok("stop", run);
  }
});

/** Where a run has its values from. With `none` a `{run.KEY}` stays as it is written. */
const WAYS = ["values", "defaults", "both", "params", "none"] as const;

const fill = (text: string, values: Values): string => text.replace(/\{run\.(\w+)\}/gu, (whole, key: string) => values[key] ?? whole);

type Drawn = { readonly graph: object; readonly steps: readonly Step[]; readonly shared: string; readonly values: Values; readonly given: Values; readonly way: typeof WAYS[number] };

/** A graph of `gen.ts` behind one finished step and a question, with names in its texts. No value has a `{run.KEY}` in it, which a
 *  patch would fill like one that an author wrote. */
function drawn(seed: number, r: Rng): Drawn {
  const way = WAYS[seed % WAYS.length] ?? "values";
  const all: Values = { TOPIC: `rain${r.pick(["", " $& co", " {in} May", "\nand wind"])}`, WHO: r.pick(["Ann", "Bo"]) };
  const shared = r.pick(["All on {run.TOPIC}.", "{run.TOPIC}", "For {run.WHO}: {run.TOPIC}", "{run.WHO} asks.", "Plain words.", ""]);
  const contextOf = (id: string): object => r.pick([{}, {}, { context: `Own of ${id}.` }, { context: `Own of ${id}, {run.WHO}.` }, { context: `${shared} Own of ${id}.` }, { context: `${shared}\n\n${shared}` }, { context: `${shared}s, for ${id}.` }, { context: `${shared}-Marie, for ${id}.` }]);
  const { nodes } = gauntletCase(seed, 3 + r.int(5)).graph as unknown as { readonly nodes: readonly Step[] };
  const steps = [agent("first", contextOf("first")), { ...HOLD, after: ["first"] }, ...nodes.map(({ rework: _loop, ...step }) => ({
    ...step, ...(step["after"] === undefined ? { after: ["hold"] } : {}), ...(step["type"] === "agent" ? contextOf(String(step["id"])) : {}),
  }))] as unknown as readonly Step[];
  const used = Object.keys(all).filter((key) => `${shared}${JSON.stringify(steps)}`.includes(`{run.${key}}`));
  const pick = (is: (nth: number) => boolean, from = all): Values => Object.fromEntries(used.flatMap((key, nth) => is(nth) ? [[key, from[key] ?? ""]] : []));
  const contract = used.length === 0 || way === "values" || way === "none" ? {}
    : way === "params" ? { params: Object.fromEntries(used.map((key, nth) => [key, nth === 0 ? { kind: "pin" } : { kind: "tune", domain: [all[key], "other"], default: all[key] }])) }
      : { run_context: { defaults: way === "defaults" ? pick(() => true) : { ...pick(() => true), ...pick((nth) => nth === 0, { TOPIC: "fog", WHO: "Cy" }) } } };
  return {
    way, steps, shared, values: way === "none" ? {} : pick(() => true), given: way === "values" ? pick(() => true) : way === "both" || way === "params" ? pick((nth) => nth === 0) : {},
    graph: { name: "drawn", ...contract, ...(shared === "" ? {} : { defaults: { context: shared } }), nodes: steps },
  };
}

/** What a step reads as its context when it says `own`. Behind a shared context with a value in it may come punctuation and then a space. */
function withShared(shared: string, own: unknown, values: Values): string {
  const [all, mine] = [fill(shared, values), typeof own === "string" ? fill(own, values) : ""];
  if (mine === "") return all;
  const goesOn = all !== shared && !/^[.,:;!?-]*(?:\s|$)/u.test(mine.slice(all.length));
  return mine.startsWith(all) && !goesOn ? mine : `${all}\n\n${mine}`;
}

/** A change of a step that no other draw makes, or none for a step that has nothing to say. */
function changeOf(r: Rng, { shared, values }: Drawn, { id, type, question, goal }: Step, nth: number): Readonly<Record<string, unknown>> | undefined {
  const other = `another ${String(nth)}`;
  if (type === "echo") return { output: { echoed: other } };
  if (type === "gate") return question === undefined ? undefined : { question: `${other}?` };
  if (type !== "agent") return undefined;
  const context = r.pick([undefined, null, `${other} of ${id}`, `${other}, {run.WHO}`, `${shared} ${other}`, `${shared} ${other}, {run.WHO}`, `${fill(shared, values)} ${other}`, `${shared}s, ${other}`, `${fill(shared, values)}s, ${other}`, `${fill(shared, values)}-Marie, ${other}`]);
  // A context may be as it was, so the goal is another one each time.
  return { goal: `${String(goal)} ${other}`, ...(context === undefined || (typeof context === "string" && fill(context, values).includes("{run.")) ? {} : { context }) };
}

test("for each graph, its values and a patch of some steps, those steps are changed alone, and the shared context stands in front of each as it did", { timeout: 60_000 + CASES * 10_000 }, async () => {
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const r = rng(seed);
    const made = drawn(seed, r);
    const { graph, steps, shared, values, given, way } = made;
    const what = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1 (${way}, shared ${JSON.stringify(shared)})`;
    const at = box({ "*": { says: { ok: true } } });
    const file = at.file("drawn.json", graph);
    const isSaved = way !== "none" && r.chance(0.4);
    if (isSaved) await at.ok("save", "drawn", file);
    const run = String((await at.ok("run", ...(isSaved ? ["--from", "drawn"] : [file]), ...(Object.keys(given).length === 0 ? [] : ["--values", JSON.stringify(given)]))).run);
    assert.equal((await at.ok("wait", run)).status, "held", what);
    assert.deepEqual((await at.ok("diff", run, "--graph", file)).changed ?? [], [], `${what}: the graph of the run, whole`);

    const isAgent = ({ type }: Step): boolean => type === "agent";
    const contexts = new Map(steps.filter(isAgent).map(({ id, context }) => [id, withShared(shared, context, values)]));
    let starts = 1;
    for (let round = 0, rounds = r.int(3); round < rounds; round += 1) {
      const nodes = Object.fromEntries(steps.flatMap((step) => {
        const change = step.id === "hold" || !r.chance(0.4) ? undefined : changeOf(r, made, step, round);
        return change === undefined ? [] : [[step.id, change]];
      }));
      const patch = JSON.stringify(Object.keys(nodes).length === 0 ? { name: `round ${String(round)}` } : { nodes });
      const done = await at.ok("amend", run, "--patch", patch);
      assert.deepEqual([...done.changed ?? []].sort(), Object.keys(nodes).sort(), `${what}: ${patch}`);
      assert.equal(done.again.includes("first"), "first" in nodes, `${what}: ${patch}`);
      if ("first" in nodes) starts += 1;
      assert.equal((await at.ok("wait", run)).status, "held", what);
      for (const [id, change] of Object.entries(nodes)) if ("context" in change) contexts.set(id, withShared(shared, change["context"], values));
    }
    assert.equal(promptsOf(at, run, "first").length, starts, `${what}: how often the finished step ran`);

    const kept = await keptOf(at, run);
    assert.deepEqual(kept.contexts, Object.fromEntries([...contexts].filter(([, context]) => context !== "")), what);
    assert.deepEqual((await at.ok("diff", run, "--graph", at.file("kept.json", kept.graph))).changed ?? [], [], `${what}: the graph that was saved from the run, whole`);
    await at.ok("stop", run);
  }
});
