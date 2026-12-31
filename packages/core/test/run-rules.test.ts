import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { hostEnv, validate } from "../src/index.ts";
import { gauntletCase, rng, type Rng } from "./support/gen.ts";
import { RUN_DIR, simulate, typedGraph, type MemoryStore, type Script, type TapeEntry } from "./support/simulate.ts";

type Row = Readonly<Record<string, JsonValue>>;
type Tape = Readonly<Record<string, TapeEntry>>;
const START_MS = 1_700_000_000_000;

function run(nodes: readonly JsonObject[], agents: Tape, { graph: top = {}, script = {} }: { graph?: JsonObject; script?: Script } = {}) {
  const { graph, wire } = typedGraph({ name: "rules", nodes: [...nodes], ...top });
  const started: { key: string; atMs: number; prompt: string }[] = [];
  const store: MemoryStore = {
    children: [],
    onStart: ({ key, speech }) => {
      const prompt = speech.before.at(-1)?.parts.map((part) => (part.kind === "text" ? part.text : "")).join("") ?? "";
      started.push({ key, atMs: speech.sentMs - START_MS, prompt });
    },
  };
  const { trace } = simulate({ name: "rules", graph, wire, trace: {},
    script: { node_timeout: 60, concurrency: 4, item_concurrency: 8, agents, ...script } }, START_MS, store);
  const rows = trace["nodes"] as Record<string, Row>;
  const ledger = store.files?.get(`${RUN_DIR}/budget_ledger.json`);
  return {
    verdict: trace["verdict"], closer: trace["runner_exit"], rows, started,
    status: (id: string) => String(rows[id]?.["status"] ?? "pending"),
    ledger: ledger === undefined ? undefined : JSON.parse(ledger.text) as JsonObject,
  };
}

const agent = (id: string, extra: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "g", ...extra });
const says = (answer: JsonValue, extra: TapeEntry = {}): TapeEntry => ({ answer, ...extra });
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const idOf = (node: JsonObject): string => String(node["id"]);
const afterOf = (node: JsonObject): readonly string[] => (node["after"] ?? []) as string[];

function forSeeds(count: number, check: (r: Rng, seed: number) => void): void {
  for (let seed = 1; seed <= count; seed += 1) {
    try { check(rng(seed * 7919), seed); } catch (thrown) {
      throw new Error(`seed ${String(seed)}: ${thrown instanceof Error ? thrown.message : String(thrown)}`, { cause: thrown });
    }
  }
}

function conditional(r: Rng, seed: number): { readonly nodes: readonly JsonObject[]; readonly tape: Tape; readonly gates: Record<string, string> } {
  const { graph, tape } = gauntletCase(seed, 3 + r.int(7));
  const agents = tape["agents"] as Record<string, TapeEntry>;
  const nodes = (graph["nodes"] as readonly JsonObject[]).map((made): JsonObject => {
    const { rework: _loop, consolidate: _fold, effects: _files, on_fail: _catch, when: _when, skip_ok: _ok, alternate_validation: _alt, ...node } = made;
    if (node["type"] !== "agent" && node["type"] !== "gate") return node;
    const heads = (graph["nodes"] as readonly JsonObject[]).filter((head) => afterOf(node).includes(idOf(head)) && head["fanout"] === undefined);
    const conditions = heads.flatMap((head) => head["type"] === "agent" ? [`out.${idOf(head)}.verdict == 'stop'`, `out.${idOf(head)}.verdict == 'ship'`]
      : head["question"] !== undefined ? [`out.${idOf(head)}.answer == 'ok'`] : []);
    if (conditions.length === 0 || r.chance(0.2)) return node;
    const others = (graph["nodes"] as readonly JsonObject[]).map(idOf).filter((id) => id !== idOf(node));
    const pays = r.pick<JsonObject>([{}, {}, { skip_ok: false }, { skip_ok: true }, { alternate_validation: r.pick(others) }]);
    const dies = node["type"] === "agent" && node["fanout"] === undefined && r.chance(0.3);
    if (dies) agents[idOf(node)] = { exit: 1 };
    return { ...node, when: r.pick(conditions), ...pays, ...(r.chance(0.15) ? { on_skip: "pass" } : {}), ...(dies ? { on_fail: "skip" } : {}) };
  });
  return { nodes, tape: agents, gates: tape["gates"] as Record<string, string> };
}

test("skips: a step that its own condition skipped owes a reason once a step behind it is done", () => {
  const seen = { owed: 0, paid: 0, altPaid: 0, altUnpaid: 0, caught: 0, cascade: 0, gate: 0 };
  forSeeds(600, (r, seed) => {
    const { nodes, tape, gates } = conditional(r, seed);
    const got = run(nodes, tape, { script: { gates } });
    if (got.closer !== "done" && !String(got.closer).startsWith("blocked by skip_unvalidated")) return;
    const behind = (id: string): string[] => {
      const direct = nodes.filter((node) => afterOf(node).includes(id)).map(idOf);
      return [...new Set([...direct, ...direct.flatMap(behind)])];
    };
    const owed: string[] = [];
    for (const node of [...nodes].sort((a, b) => idOf(a).localeCompare(idOf(b)))) {
      const id = idOf(node);
      if (got.status(id) !== "skipped") continue;
      // Not by its own condition: everything before it was skipped, or it ran and died.
      if (afterOf(node).every((dep) => got.status(dep) === "skipped")) { seen.cascade += 1; continue; }
      if (got.started.some(({ key }) => key === `${id}#0`)) { seen.caught += 1; continue; }
      assert.notEqual(node["on_skip"], "pass", `${id} passes when its condition is false: ${JSON.stringify(nodes)}`);
      const done = behind(id).filter((other) => got.status(other) === "done").sort((a, b) => a.localeCompare(b));
      if (done.length === 0) continue;
      const alternate = node["alternate_validation"];
      if (node["skip_ok"] === true) { seen.paid += 1; continue; }
      if (alternate !== undefined && got.status(String(alternate)) === "done") { seen.altPaid += 1; continue; }
      seen.owed += 1;
      if (alternate !== undefined) seen.altUnpaid += 1;
      if (node["type"] === "gate") seen.gate += 1;
      owed.push(`${id} -> ${done.join(",")} (${alternate === undefined ? "no alternate_validation, no skip_ok" : `named alternate \`${String(alternate)}\` never ran green`})`);
    }
    assert.deepEqual([got.closer, got.verdict],
      owed.length === 0 ? ["done", "done"] : [`blocked by skip_unvalidated: ${owed.join("; ")}`, "failed"], JSON.stringify(nodes));
  });
  for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 5, `${kind}: only ${String(count)} in all the runs: ${JSON.stringify(seen)}`);
});

test("skips: a step whose every way on is unused is a dead end, unless one was taken and caught or there is only one", () => {
  const unused = { when: "out.a.verdict == 'no'" };
  const CASES: readonly (readonly [string, readonly JsonObject[], string])[] = [
    ["both unused", [agent("b", { after: ["a"], ...unused }), agent("c", { after: ["a"], ...unused })], "blocked by failed dead_end at a"],
    ["one was taken, died and was caught", [agent("b", { after: ["a"], ...unused }), agent("c", { after: ["a"], requires: { b: ["verdict"] }, on_fail: "skip" })], "done"],
    ["the only one", [agent("b", { after: ["a"], ...unused })], "done"],
  ];
  for (const [title, behind, closer] of CASES) {
    const got = run([agent("a"), ...behind], { "*": says({ verdict: "ship" }) });
    assert.deepEqual([got.closer, got.verdict], [closer, closer === "done" ? "done" : "failed"], title);
  }
});

test("budget: a step starts only while what was spent and the mean of a step stay under the cap", () => {
  const seen = { refused: 0, under: 0 };
  // A ledger another run left in the run dir: kept when nothing is refused, replaced when one is.
  const older: JsonObject = { cause: "budget_exhausted", never_launched: ["older"], refusals: [{ step: "older", scope: "run", cap: 1, spent: 1, est: 1 }] };
  forSeeds(60, (r) => {
    const ids = Array.from({ length: 2 + r.int(5) }, (_v, at) => `s${String(at)}`);
    const nodes = ids.map((id, at) => agent(id, { after: ids.slice(0, at).filter(() => r.chance(0.5)) }));
    const spends = new Map(ids.map((id) => [id, r.chance(0.2) ? 0 : 1 + r.int(400)]));
    const tape: Tape = Object.fromEntries([...spends].map(([id, spend_tokens]) => [id, says({ n: 1 }, { spend_tokens })]));
    /** What was spent before each start, and at the end, with the mean over the steps that metered any. */
    const meter = (order: readonly string[]) => [...order, ""].map((_id, at) => {
      const metered = order.slice(0, at).map((id) => spends.get(id) ?? 0).filter((spend) => spend > 0);
      const spent = metered.reduce((sum, spend) => sum + spend, 0);
      return { spent, est: metered.length === 0 ? 0 : Math.floor(spent / metered.length) };
    });
    // One step at a time, so what a step weighs is all that was spent before it.
    const under = (cap: number | undefined, scope: "run" | "node" | "both") => {
      const budget: JsonObject = cap === undefined ? {} : { budget: { tokens: cap } };
      return run(scope === "run" ? nodes : nodes.map((node) => ({ ...node, ...budget })), tape,
        { graph: scope === "node" ? {} : budget, script: { concurrency: 1, files: { "budget_ledger.json": JSON.stringify(older) } } });
    };
    const orderOf = (got: ReturnType<typeof run>): string[] => got.started.map(({ key }) => key.split("#")[0] ?? "");
    const free = meter(orderOf(under(undefined, "run")));
    for (const scope of ["run", "node", "both"] as const) {
      // Under its own cap a step has spent nothing yet.
      const weigh = ({ spent, est }: { spent: number; est: number }): number => (scope === "node" ? 0 : spent) + est;
      for (const cap of new Set(free.flatMap((at) => [weigh(at), weigh(at) + 1]).filter((tokens) => tokens > 0))) {
        const got = under(cap, scope);
        const order = orderOf(got);
        const before = meter(order);
        const label = `${scope} cap ${String(cap)} over ${JSON.stringify([...spends])}, started ${order.join()}`;
        for (const [at, id] of order.entries()) assert.ok(weigh(before[at]!) < cap, `${label}: ${id} started over the cap`);
        const refused = ids.filter((id) => got.rows[id]?.["error_class"] === "budget_exhausted");
        if (refused.length === 0) {
          seen.under += 1;
          assert.deepEqual([got.verdict, order.length, got.ledger], ["done", ids.length, older], label);
          continue;
        }
        seen.refused += 1;
        const { spent, est } = before.at(-1)!;
        assert.ok(weigh({ spent, est }) >= cap, `${label}: ${refused.join()} refused under the cap`);
        assert.deepEqual([got.verdict, got.closer], ["partial", "budget_exhausted"], label);
        // The step's own cap speaks first.
        const broke = scope === "both" ? (est >= cap ? "node" : "run") : scope;
        assert.deepEqual(got.ledger, {
          cause: "budget_exhausted", never_launched: ids.filter((id) => !order.includes(id)),
          refusals: refused.map((step) => ({ step, scope: broke, cap, spent: broke === "run" ? spent : 0, est })),
        }, label);
      }
    }
  });
  assert.ok(seen.refused >= 50 && seen.under >= 50, JSON.stringify(seen));
});

test("fan: a free lane takes the next item at once, and each answer reaches one consolidate batch with the time it took", () => {
  forSeeds(80, (r) => {
    const items = Array.from({ length: 1 + r.int(9) }, (_v, at) => ({ sleep: r.int(4), dies: at > 0 && at % 3 === 0 && r.chance(0.5) }));
    const [lanes, seats, batch] = [1 + r.int(4), 1 + r.int(4), 1 + r.int(3)];
    const got = run([
      agent("fan", { fanout: { goal: "do {item}", items: items.map((_item, at) => `i${String(at)}`), quorum_mode: "all" } }),
      agent("fold", { after: ["fan"], consolidate: { from: "fan", batch } }),
    ], {
      ...Object.fromEntries(items.map(({ sleep, dies }, at) => [`fan#${String(at)}`, { sleep_before: sleep, ...(dies ? { exit: 1 } : { answer: { at } }) }])),
      fold: says({ consolidated: 1 }),
    }, { script: { concurrency: seats, item_concurrency: lanes } });

    const free = Array.from({ length: Math.min(lanes, seats) }, () => 0);
    const starts = items.map(({ sleep }, at) => {
      free.sort((a, b) => a - b);
      const atMs = free[0] ?? 0;
      free[0] = atMs + sleep * 1000;
      return { key: `fan#${String(at)}`, atMs };
    });
    const label = JSON.stringify({ items, lanes, seats, batch });
    assert.deepEqual(got.started.filter(({ key }) => key.startsWith("fan#")).map(({ key, atMs }) => ({ key, atMs })), starts, label);

    const batches = got.started.filter(({ key }) => key.startsWith("fold#"))
      .map(({ prompt }) => JSON.parse(/```json\n([\s\S]*?)\n```/u.exec(prompt)?.[1] ?? "[]") as JsonObject[]);
    assert.ok(batches.every((rows) => rows.length <= batch), label);
    assert.deepEqual(batches.flat().sort((a, b) => Number(a["index"]) - Number(b["index"])), items.flatMap(({ sleep, dies }, index) =>
      dies ? [] : [{ index, item: `i${String(index)}`, status: "done", error_class: null, ms: sleep * 1000, output: { at: index } }]), label);
  });
});

test("fan: one with no items stops the run, but not what was ready beside it, nor a gate", () => {
  forSeeds(60, (r) => {
    const beside = Array.from({ length: 1 + r.int(4) }, (_v, at) => `beside${String(at)}`);
    const later = Array.from({ length: r.int(4) }, (_v, at) => `later${String(at)}`);
    const timers = new Set([...beside, ...later].filter(() => r.chance(0.3)));
    const step = (id: string, after: string[]): JsonObject => timers.has(id) ? { id, type: "gate", after, wait: { wait_s: 1 + r.int(3) } } : agent(id, { after });
    const rest = [agent("fan", { after: ["seed"], fanout: { goal: "do {item}", items_from: "seed.items" } }),
      ...beside.map((id) => step(id, ["seed"])), ...later.map((id) => step(id, [r.pick(beside)]))];
    for (let at = rest.length - 1; at > 0; at -= 1) {
      const swap = r.int(at + 1);
      [rest[at], rest[swap]] = [rest[swap]!, rest[at]!];
    }
    const got = run([agent("seed"), ...rest], { seed: says({ items: [] }), "*": says({ n: 1 }, { sleep_before: r.int(3) }) },
      { script: { concurrency: 1 + r.int(3) } });
    assert.deepEqual([got.rows["fan"]?.["error_class"], got.closer, got.verdict], ["fanout_empty", "aborted by fan", "failed"]);
    assert.deepEqual([...beside, ...later].map((id) => [id, got.status(id)]),
      [...beside, ...later].map((id) => [id, beside.includes(id) || timers.has(id) ? "done" : "pending"]), JSON.stringify(rest));
  });
});

test("fan: one behind a skipped step is skipped, and one behind an empty list fails with its join, however the steps are listed", () => {
  const steps = [agent("list", { after: ["ask"] }), agent("fan", { after: ["list"], fanout: { goal: "do {item}", items_from: "list.items" } }),
    { id: "both", type: "join", after: ["fan"], keys: { n: "fan.n" } }, { id: "ask", type: "echo", output: { go: true } }] satisfies JsonObject[];
  for (const listed of [steps, [...steps].reverse()]) {
    const skipped = run(listed.map((step) => step.id === "list" ? { ...step, when: "out.ask.go == false" } : step), { "*": says({ items: [1] }) });
    assert.deepEqual([...["list", "fan", "both"].map(skipped.status), skipped.verdict], ["skipped", "skipped", "skipped", "done"]);
    const empty = run(listed, { "*": says({ items: [] }) });
    assert.deepEqual([...["list", "fan", "both"].map(empty.status), empty.closer], ["done", "failed", "failed", "aborted by fan"]);
    assert.deepEqual([empty.rows["fan"]?.["error_class"], empty.rows["both"]?.["error"]], ["fanout_empty", "join parent failed: fan"]);
  }
});

test("join: a parent whose failure `on_fail` catches is a skipped one, whenever it ends, and any other failure fails the join", () => {
  const join = { id: "both", type: "join", after: ["good", "bad"], keys: { good: "good.n", bad: "bad.n" } };
  const plan = agent("plan");
  for (const [order, badS, goodS] of [["first", 1, 5], ["with it", 3, 3], ["last", 5, 1]] as const) {
    const end = (onFail: string | undefined) => {
      const once = { retry: { transient: 0, bounded: 0 } };
      const got = run([agent("bad", { ...once, ...(onFail === undefined ? {} : { on_fail: onFail }) }), agent("good"), ...(onFail === "plan" ? [plan] : []), join],
        { bad: { error: "HTTP 400: no", sleep_before: badS }, "*": { ...says({ n: 1 }), sleep_before: goodS } });
      return [got.status("bad"), got.status("both"), got.verdict, got.rows["both"]?.[got.status("both") === "done" ? "output" : "error"]];
    };
    for (const caught of ["skip", "plan"]) assert.deepEqual(end(caught), ["skipped", "done", "done", { good: 1 }], `${caught}, it ends ${order}`);
    for (const stands of [undefined, "abort"]) assert.deepEqual(end(stands).slice(0, 3), ["failed", "failed", "failed"], `${String(stands)}, it ends ${order}`);
  }
});

test("join: after_partial and order_only release it onto a partial parent, and a plain edge blocks", () => {
  const partial = says({ x: 42 }, { exit: 1, stderr: "cut" });
  const other = says({ y: 77 });
  const of = (got: ReturnType<typeof run>, id = "down"): readonly [string, JsonValue | undefined] =>
    [got.status(id), got.rows[id]?.[got.status(id) === "done" ? "output" : "error"]];
  const oneParent = (extra: JsonObject) => run(
    [agent("up"), { id: "down", type: "join", after: ["up"], keys: { answer: "up.x" }, ...extra }],
    { up: partial },
  );
  assert.deepEqual(of(oneParent({})), ["failed", "blocked_by_partial_ancestor: up"]);
  assert.deepEqual(of(oneParent({ after_partial: true })), ["done", { answer: 42 }]);
  assert.deepEqual(of(oneParent({ after_partial: false })), ["failed", "blocked_by_partial_ancestor: up"]);
  assert.deepEqual(of(oneParent({ order_only: [] })), ["failed", "blocked_by_partial_ancestor: up"]);
  assert.deepEqual(of(oneParent({ order_only: ["up"] })), ["done", { answer: 42 }]);
  assert.deepEqual(of(oneParent({ wait: "any", after_partial: true })), ["done", { answer: 42 }]);
  assert.deepEqual(of(oneParent({ wait: "any", order_only: ["up"] })), ["done", { answer: 42 }]);
  const twoParents = (extra: JsonObject) => run(
    [agent("up"), agent("other"), { id: "down", type: "join", after: ["up", "other"], keys: { answer: "other.y" }, ...extra }],
    { up: partial, other },
  );
  assert.deepEqual(of(twoParents({ order_only: ["up"] })), ["done", { answer: 77 }]);
  assert.deepEqual(of(twoParents({ wait: "any", order_only: ["up"] })), ["done", { answer: 77 }]);
});

test("fan: an item is held to the fan's schema, or to the node's when the fan has none or an empty one", () => {
  const needs = (key: string): JsonObject => ({ type: "object", required: [key] });
  for (const node of [{}, { schema: needs("node") }]) {
    for (const [fan, held] of [[{}, "node"], [{ schema: {} }, "node"], [{ schema: needs("fan") }, "fan"]] as const) {
      for (const said of ["node", "fan"]) {
        const got = run([agent("fan", { ...node, fanout: { goal: "do {item}", items: ["a"], ...fan } })], { "*": says({ [said]: 1 }) });
        const [item] = (got.rows["fan"]?.["output"] as { all_results: JsonObject[] } | undefined)?.all_results ?? [];
        const fits = said === held || (held === "node" && !("schema" in node));
        assert.deepEqual([item?.["status"], item?.["error_class"]], fits ? ["done", undefined] : ["failed", "schema"], JSON.stringify({ node, fan, said }));
      }
    }
  }
});

test("fan: one pass fills `{item.field}` and `{field}`, and leaves every other token alone", () => {
  const goal = "r {item.field} {field} {item.a.b} {item.missing} {item.item} {item.index} {item.none} {none} {index}";
  const { started } = run([{ id: "fan", type: "agent", fanout: { goal, items: ["x", "{index}"].map((field) => ({ field, a: { b: 1 }, none: null })) } }], { "*": says({ n: 1 }) });
  assert.deepEqual(started.map(({ prompt }) => prompt.split("\n\n")[0]),
    ["r x x {item.a.b} {item.missing} {item.item} {item.index}  None 0", "r {index} {index} {item.a.b} {item.missing} {item.item} {item.index}  None 1"]);
});

const LANES: readonly JsonObject[] = [{ lane: "beta", goal: "ship gamma" }, { lane: "gamma" }];
const GOALS: readonly (readonly [string, string, readonly JsonValue[], readonly string[]])[] = [
  ["a goal that names a neighbour's value and not its own gives way to the template", "{lane} ship", [...LANES, { lane: "delta", goal: "carry delta" }],
    ["MISSION\n\nbeta ship", "gamma ship", "MISSION\n\ncarry delta"]],
  ["one that names its own too is its own", "{lane} ship", [{ lane: "beta", goal: "ship beta and gamma" }, { lane: "gamma" }], ["MISSION\n\nship beta and gamma", "gamma ship"]],
  ["the template's `{item.goal}` compares nothing", "{item.goal} shipped", LANES, ["MISSION\n\nship gamma", "{item.goal} shipped"]],
  ["the template is filled for this item, dotted names too", "{item.lane} ship {item.tag}", LANES, ["MISSION\n\nbeta ship {item.tag}", "gamma ship {item.tag}"]],
  ["a field that is no text reads as Python's str() of it, which escapes what cannot be seen", "M {v}", [{ v: { note: "a\u2028b", k: "x\u200by", c: "\u007f", ctl: "\u0001" } }],
    ["M {'note': 'a\\u2028b', 'k': 'x\\u200by', 'c': '\\x7f', 'ctl': '\\x01'}"]],
  ["and picks its quotes", "M {v}", [{ v: { q: "it's", d: 'say "hi"' } }], [`M {'q': "it's", 'd': 'say "hi"'}`]],
  ["a whole item reads as JSON, which does not", "M {item}", [{ note: "a\u2028b", ctl: "\u0001" }], ['M {"note": "a\u2028b", "ctl": "\\u0001"}']],
];
for (const [title, goal, items, goals] of GOALS) {
  test(`fan goal: ${title}`, () => {
    const { started } = run([agent("fan", { goal: "MISSION", fanout: { goal, items: [...items], quorum_mode: "all" } })], { "*": says({ n: 1 }) });
    assert.deepEqual(started.map(({ prompt }) => prompt.split("\n\n## Inputs")[0]), goals);
  });
}

const tallied = (claim: JsonValue | undefined, extra: JsonObject = {}) => {
  const got = run([agent("fan", { fanout: { goal: "do {item}", items: ["a", "b", "c"], quorum_mode: "all" } }), agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 3 }, ...extra })],
    { fold: says(claim === undefined ? {} : { consolidated: claim }), "*": says({ n: 1 }) });
  const { consolidated, missing, verdict, batches } = (got.rows["fold"]?.["output"] ?? {}) as Row;
  return { consolidated, missing, verdict, claimed: (batches as Row[])[0]?.["claimed_consolidated"] };
};

test("fold: the count is the engine's, and a batch that counted otherwise is quoted beside it", () => {
  for (const [claim, claimed] of [[4, 4], [1, 1], [0, 0], [3, undefined], [undefined, undefined], ["two", undefined], [-1, undefined], [1.5, undefined], [null, undefined]] as const) {
    assert.deepEqual(tallied(claim), { consolidated: 3, missing: [], verdict: "consolidated", claimed }, JSON.stringify(claim));
  }
  // The schema refuses this answer, so the batch folded nothing, whatever it says.
  assert.deepEqual(tallied(3, { schema: { type: "object", required: ["never"] } }), { consolidated: 0, missing: [0, 1, 2], verdict: "consolidated_partial", claimed: 3 });
});

test("fold: a batch reads its rows up to 8,000 characters, a face counts as one, and the cut names the files behind it", () => {
  // 7,876 fits; 7,877 and 7,878 cut the rows' closing bracket.
  for (const [sizes, files] of [[[7_700], undefined], [[7_876], undefined], [[7_877], "/weef-sim/nodes/fan.0.json"], [[7_878], "/weef-sim/nodes/fan.0.json"], [[8_100], "/weef-sim/nodes/fan.0.json"], [[100, 7_656], "/weef-sim/nodes/fan.1.json"], [[100, 9_000], "/weef-sim/nodes/fan.1.json"], [[5_000, 5_000, 5_000], "/weef-sim/nodes/(2 records)"]] as const) {
    const got = run([agent("fan", { fanout: { goal: "do {item}", items: sizes.map(String), quorum_mode: "all" } }), agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: sizes.length } })],
      { ...Object.fromEntries(sizes.map((size, at) => [`fan#${String(at)}`, says({ t: "😀".repeat(size) })])), fold: says({ n: 1 }) });
    const rows = sizes.map((size, index) => ({ index, item: String(size), status: "done", error_class: null, ms: 0, output: { t: "😀".repeat(size) } }));
    const body = [...JSON.stringify(rows, null, 1)];
    const [cut, advice] = files === undefined ? ["", ""]
      : [`\n…[truncated ${String(body.length - 8_000)} chars; full records at ${files}]`, `\n[truncated: read ${files} for the full records before deciding coverage]`];
    assert.equal(got.started.at(-1)?.prompt.split("\n\n## Inputs")[0],
      `g\n\n## Batch 1 — ${String(sizes.length)} finished fan-out members (indices [${sizes.map((_size, at) => at).join(", ")}])\n\`\`\`json\n${body.slice(0, 8_000).join("")}${cut}\n\`\`\`${advice}`);
  }
});

test("inputs: an answer is cut at 8,000 characters and a prompt refused past 200,000, and a face counts as one", () => {
  const faces = "😀".repeat(7_900);
  const after = Array.from({ length: 26 }, (_v, at) => `e${String(at)}`);
  for (const [count, status] of [[25, "done"], [26, "failed"]] as const) {
    const got = run([...after.slice(0, count).map((id): JsonObject => ({ id, type: "echo", output: { faces } })), agent("reads", { after: after.slice(0, count) })], { reads: says({ n: 1 }) });
    assert.equal(got.status("reads"), status, `${String(count)} answers: ${String(got.rows["reads"]?.["error"])}`);
    if (status === "done") assert.equal(got.started[0]?.prompt.split(faces).length, count + 1);
    else assert.match(String(got.rows["reads"]?.["error"]), /^inputs: assembled 20\d{4} chars exceeds the 200000-char input budget/u);
  }
});

test("files: each declared row is judged on its own, and an answer does not stand in for a file", () => {
  const seen = { done: 0, partial: 0, unproven: 0, silent: 0 };
  forSeeds(150, (r) => {
    const FILE = "work/s/out";
    const text = "x".repeat(r.int(6));
    const bytes = text.length + 1;
    const declared = Array.from({ length: 1 + r.int(4) }, (): { readonly row: JsonObject; readonly why?: string } => r.pick([
      { row: { file: FILE } }, { row: { file: FILE, min_bytes: bytes } }, { row: { file: FILE, sha256: sha(`${text}\n`) } },
      { row: { file: FILE, min_bytes: bytes + 1 }, why: `${FILE}: ${String(bytes)}B < min_bytes ${String(bytes + 1)}` },
      { row: { file: FILE, sha256: sha("other") }, why: `${FILE}: sha256 mismatch (got ${sha(`${text}\n`)})` },
      { row: { file: "work/s/none" }, why: "work/s/none: missing under the run dir" },
    ]));
    const [dies, silent] = [r.chance(0.5), r.chance(0.2)];
    const answer = { n: 1, status: "done", remaining: [] };
    const got = run([agent("s", { effects: declared.map(({ row }) => row) }), agent("after", { after: ["s"], after_partial: true })], {
      s: { files: { [FILE]: text }, ...(dies || silent ? { exit: 1, stderr: "boom" } : {}), ...(silent ? {} : { answer }) }, after: says({ n: 1 }),
    });
    const { status, error, error_class: errorClass, output, effect_receipts: receipts } = got.rows["s"] ?? {};
    const missed = declared.flatMap(({ why }) => why === undefined ? [] : [why]);
    const label = JSON.stringify({ declared, dies, silent });
    if (silent) {
      seen.silent += 1;
      assert.deepEqual([status, error, output, receipts, got.status("after")], ["failed", "child exited rc=1: boom", undefined, undefined, "pending"], label);
      return;
    }
    assert.deepEqual((receipts as JsonObject[]).map((receipt) => receipt["ok"]), declared.map(({ why }) => why === undefined), label);
    assert.deepEqual(output, answer, label);
    if (missed.length > 0) {
      seen.unproven += 1;
      assert.deepEqual([status, errorClass, error, got.status("after")], ["failed", "effect_receipt", `effect_receipt_unproven: ${missed.join("; ")}`, "pending"], label);
      return;
    }
    seen[dies ? "partial" : "done"] += 1;
    assert.deepEqual([status, got.status("after")], [dies ? "partial" : "done", "done"], label);
  });
  for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 5, `${kind}: only ${String(count)}: ${JSON.stringify(seen)}`);
});

test("deaths: what a dead child leaves decides its row", () => {
  const got = run([agent("spoke"), agent("wrote"), agent("cut"), agent("silent"), agent("after", { after: ["spoke"] })], {
    spoke: says({ n: "spoke" }, { exit: 1, stderr: "x" }),
    wrote: { answer_json: '{"n":"wrote"}', exit: 1 },
    cut: { reply: 'Working.\n```json\n{"n": "cu', exit: 1 },
    silent: { exit: 7 }, after: says({ n: 1 }),
  });
  const of = (id: string) => [got.rows[id]?.["status"], got.rows[id]?.["error"], got.rows[id]?.["output"]];
  assert.deepEqual(of("spoke"), ["partial", "child exited rc=1 (answer harvested from stdout)", { n: "spoke" }]);
  assert.deepEqual(of("wrote"), ["partial", "child exited rc=1 (answer harvested from workdir)", { n: "wrote" }]);
  assert.deepEqual([got.status("cut"), got.rows["cut"]?.["output"]], ["failed", undefined]);
  assert.deepEqual(of("silent"), ["failed", "child exited rc=7: ", undefined]);
  assert.match(String(got.rows["after"]?.["error"]), /^blocked_by_partial_ancestor: spoke/u);
});

test("deaths: `harvest_policy: validate` ends a step done only on a full answer to its schema, and never the exit handler", () => {
  const validate = { harvest_policy: "validate" };
  const schema = { type: "object", required: ["n"] };
  const dies = (status: string): TapeEntry => says({ n: 1, status, remaining: [] }, { exit: 1 });
  const got = run([agent("full", { ...validate, schema }), agent("blocked", { ...validate, schema }), agent("no_schema", validate), agent("handler", { ...validate, schema })],
    { full: dies("done"), blocked: dies("blocked"), no_schema: dies("done"), handler: dies("done") }, { graph: { on_exit: "handler" } });
  assert.deepEqual(["full", "blocked", "no_schema", "handler"].map(got.status), ["done", "partial", "partial", "partial"]);
});

test("`defaults.after_partial` holds for the agents, gates and joins that do not say it themselves", () => {
  const nodes = [agent("p"), agent("goes", { after: ["p"] }), agent("own", { after: ["p"], after_partial: false }), { id: "gate", type: "gate", wait: { wait_s: 1 }, after: ["p"] },
    { id: "join", type: "join", keys: { n: "p.n" }, after: ["p"] }, { id: "ownJoin", type: "join", keys: { n: "p.n" }, after: ["p"], after_partial: false }];
  const ends = (graph: JsonObject) => {
    const door = validate({ name: "rules", nodes, ...graph }, hostEnv());
    assert.ok(door.ok);
    const got = run(door.baked["nodes"] as JsonObject[], { p: says({ n: 1 }, { exit: 1 }), "*": says({ n: 1 }) }, { graph });
    return ["p", "goes", "own", "gate", "join", "ownJoin"].map(got.status);
  };
  assert.deepEqual(ends({ defaults: { after_partial: true } }), ["partial", "done", "failed", "done", "done", "failed"]);
  assert.deepEqual(ends({}), ["partial", "failed", "failed", "failed", "failed", "failed"]);
});

test("a run that waits for a person says at which gate", () => {
  const got = run([{ id: "ask", type: "gate", question: "q?", options: ["yes", "no"] }, agent("after", { after: ["ask"] })], { "*": says({ n: 1 }) });
  assert.deepEqual([got.verdict, got.closer, got.status("after")], ["held", "held at ask", "pending"]);
});

test("a stored record whose status no build of ours writes is no record: its step runs again", () => {
  const { graph, wire } = typedGraph({ name: "status", nodes: [agent("one"), agent("two", { after: ["one"] })] });
  const fixture = { name: "status", graph, wire, trace: {}, script: { agents: { "*": says({ n: 1 }) } } };
  const store: MemoryStore = { children: [], onCommit: (side, { records }) => {
    if (side === "after" && Object.keys(records).length === 1) throw new Error("the driver died");
  } };
  assert.throws(() => simulate(fixture, START_MS, store), /the driver died/u);
  const text = JSON.stringify(store.run).replace('"status":"done"', '"status":"newer"');
  const started = new Set<string>();
  const { trace } = simulate(fixture, START_MS, { children: [], run: JSON.parse(text), onStart: ({ key }) => { started.add(key); } });
  assert.deepEqual([text.includes('"newer"'), started.has("one#0"), trace["verdict"]], [true, true, "done"]);
});
