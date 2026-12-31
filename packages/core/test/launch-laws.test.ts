import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { seatModelTable } from "../src/model-table.ts";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, next, open, openLaunch, validate, want, type Host, type Round, type Run } from "../src/index.ts";

import { NO_FILES } from "./support/simulate.ts";
const env = corpusEnv({ pathDirs: [] });
const host = (nowMs: number): Host => ({ nowMs, draw: () => 0, files: NO_FILES });
const SEAT = { provider: "seat", modelId: "m" };

function launched(graph: JsonObject): JsonObject | readonly JsonObject[] {
  const opened = open(graph, { env, runDir: "/r", model: SEAT }, host(0));
  if ("refused" in opened) return opened.refused.errors.map((row) => ({ ...row }));
  return want(opened.run).prompts[0]?.launch as unknown as JsonObject;
}

test("a step is served by its own model, else by defaults, else by the run's seat", () => {
  const step = { id: "s", type: "agent", goal: "g" };
  const cases: readonly (readonly [string, JsonObject, JsonObject])[] = [
    ["the step's own provider and model", { defaults: { model: "faux/asked-default" }, nodes: [{ ...step, provider: "faux", model: "asked-own" }] }, { provider: "faux", modelId: "asked-own" }],
    ["defaults for an unpinned step", { defaults: { model: "faux/asked-default" }, nodes: [step] }, { provider: "faux", modelId: "asked-default" }],
    ["a bare provider/id names its provider", { nodes: [{ ...step, model: "faux/asked-spelled" }] }, { provider: "faux", modelId: "asked-spelled" }],
    ["the run's seat when nothing names a model", { nodes: [step] }, { provider: "seat", modelId: "m" }],
  ];
  for (const [why, graph, route] of cases) {
    assert.deepEqual((launched({ name: "route", ...graph }) as JsonObject)["model"], route, why);
  }
});

const round = (text: string, provider: string, modelId: string, endedAtMs: number): Round => ({
  state: "ended", endedAtMs,
  turns: [
    { role: "user", parts: [{ kind: "text", text: "go" }], answered: true, inputTokens: 0 },
    { role: "assistant", parts: [{ kind: "text", text }], answered: true, inputTokens: 0, provider, modelId },
  ],
});
const recordOf = (run: Run, id: string): JsonObject => (want(run).records as unknown as Record<string, JsonObject>)[id] ?? assert.fail(`no record for ${id}`);

test("a fan-out's item rows and the row of the batch behind it carry the route that served them", () => {
  const graph: JsonObject = { name: "fan-route", nodes: [
    { id: "fan", type: "agent", provider: "faux", model: "asked-fan", fanout: { goal: "do {item}", items: ["p", "q"], quorum: 2 } },
    { id: "tally", type: "agent", provider: "faux", model: "asked-tally", after: ["fan"], consolidate: { from: "fan", batch: 2 }, goal: "fold" },
  ], result: "tally" };
  let run: Run = openLaunch(runLaunch({ graph }, { model: SEAT, restartLimit: 0, caps: { maxConcurrency: 2, maxItemConcurrency: 2 } }), "/run", host(0));
  assert.deepEqual(want(run).prompts.map(({ key, launch }) => [key, launch.model]), [
    ["fan#0", { provider: "faux", modelId: "asked-fan" }], ["fan#1", { provider: "faux", modelId: "asked-fan" }],
  ]);
  run = next(run, { rounds: {
    "fan#0/1": round(answerFence({ item: "p" }), "faux", "asked-fan", 1000),
    "fan#1/1": round(answerFence({ item: "q" }), "faux", "asked-fan", 1000),
  } }, host(1000));
  const fanRows = (recordOf(run, "fan")["output"] as JsonObject)["all_results"] as JsonObject[];
  assert.deepEqual(fanRows.map((row) => [row["served_provider"], row["served_model"]]), [["faux", "asked-fan"], ["faux", "asked-fan"]],
    "each item row names its lane's route");
  const [batch] = want(run).prompts;
  assert.ok(batch !== undefined, "the batch is asked next");
  assert.deepEqual([batch.key, batch.launch.model], ["tally#1", { provider: "faux", modelId: "asked-tally" }]);
  run = next(run, { rounds: { [batch.id]: round(answerFence({ ok: "tallied" }), "faux", "asked-tally", 2000) } }, host(2000));
  const tally = recordOf(run, "tally");
  assert.equal((tally as Record<string, unknown>)["served_model"], undefined, "the aggregate reaches no seat of its own");
  const rows = (tally["output"] as JsonObject)["batches"] as JsonObject[];
  assert.deepEqual(rows.map((row) => [row["served_provider"], row["served_model"]]), [["faux", "asked-tally"]],
    "the batch row names the route that served the batch");
});

const asking = (level: string, at: "node" | "defaults"): JsonObject => {
  const step: JsonObject = { id: "n1", type: "agent", goal: "g", ...(at === "node" ? { reasoning: level } : {}) };
  return { name: "t", nodes: [step], ...(at === "defaults" ? { defaults: { reasoning: level } } : {}) };
};

test("the door admits ultra at a step and in defaults, and refuses a rung outside the ladder at the ask", () => {
  for (const at of ["node", "defaults"] as const) {
    const admitted = validate(asking("ultra", at), hostEnv());
    assert.equal(admitted.ok, true, `ultra at ${at}: ${admitted.ok ? "" : JSON.stringify(admitted.errors)}`);
  }
  const outside = "reasoning 'extreme' invalid; allowed: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']";
  for (const [at, node, field] of [["node", "n1", "reasoning"], ["defaults", null, "defaults.reasoning"]] as const) {
    const refused = validate(asking("extreme", at), hostEnv());
    assert.equal(refused.ok, false, `extreme at ${at} is refused`);
    assert.deepEqual(refused.ok ? [] : refused.errors.map((row) => [row.node, row.field, row.msg]), [[node, field, outside]]);
  }
});

test("the level a step asks for reaches its launch in the host's own word", () => {
  const said: readonly (readonly [string, string | undefined])[] = [
    ["high", "high"], ["max", "max"], ["none", "off"], ["ultra", "max"], ["minimal", "minimal"],
  ];
  for (const [asked, level] of said) {
    const launch = launched({ name: "t", nodes: [{ id: "n1", type: "agent", goal: "g", reasoning: asked }] }) as JsonObject;
    assert.equal(launch["thinkingLevel"], level, `reasoning ${asked}`);
  }
});

test("every rung the host's ladder admits launches with a thinking level the engine can serve", () => {
  const ladder = hostEnv().reasoningLevels;
  for (const rung of ladder) {
    const launch = launched({ name: "t", nodes: [{ id: "n1", type: "agent", goal: "g", reasoning: rung }] }) as JsonObject;
    assert.notEqual(launch["thinkingLevel"], undefined, `rung ${rung} was admitted and launches with no level`);
  }
  const max = (launched({ name: "t", nodes: [{ id: "n1", type: "agent", goal: "g", reasoning: "max" }] }) as JsonObject)["thinkingLevel"];
  assert.equal((launched({ name: "t", nodes: [{ id: "n1", type: "agent", goal: "g", reasoning: "ultra" }] }) as JsonObject)["thinkingLevel"], max,
    "the ask past the ceiling is served at the ceiling");
});

test("a level's spelling and blanks resolve at the launch: case is folded, spaces trimmed, a blank is no ask", () => {
  const levelOf = (reasoning: string): unknown => {
    const graph: JsonObject = { name: "t", nodes: [{ id: "n1", type: "agent", goal: "g", reasoning }] };
    const run = openLaunch(runLaunch({ graph }, { model: SEAT, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } }), "/run", host(0));
    const [prompt] = want(run).prompts;
    return prompt === undefined ? null : (prompt.launch as unknown as JsonObject)["thinkingLevel"] ?? null;
  };
  assert.deepEqual({ "  MINIMAL ": levelOf("  MINIMAL "), "   ": levelOf("   "), turbo: levelOf("turbo") },
    { "  MINIMAL ": "minimal", "   ": null, turbo: null });
});

const capGraph = (cap: { readonly node?: number; readonly defaults?: number }): JsonObject => ({
  name: "turn-cap",
  ...(cap.defaults === undefined ? {} : { defaults: { max_turns: cap.defaults } }),
  nodes: [{ id: "a", type: "agent", goal: "g", ...(cap.node === undefined ? {} : { max_turns: cap.node }) }],
});

test("a max_turns that is not a whole number is refused at the step and in defaults, and a whole one is admitted", () => {
  const rows = (cap: Parameters<typeof capGraph>[0]) => {
    const result = validate(capGraph(cap), hostEnv());
    return result.ok ? [] : result.errors.map((row) => [row.node, row.field, row.msg]);
  };
  for (const [cap, node, field] of [[{ node: 1.5 }, "a", "max_turns"], [{ defaults: 1.5 }, null, "defaults.max_turns"]] as const) {
    assert.deepEqual(rows(cap), [[node, field, "max_turns 1.5 must be a whole number of turns"]], JSON.stringify(cap));
  }
  assert.deepEqual(rows({ node: 70, defaults: 70 }), []);
});

const TABLE_DIR = mkdtempSync(join(tmpdir(), "weef-model-table-"));
const writeTable = (name: string, text: string): string => {
  const path = join(TABLE_DIR, name);
  writeFileSync(path, text);
  return path;
};
const tableEnv = (file: string | undefined) => ({
  ...env,
  models: seatModelTable(file === undefined ? {} : { WEEF_MODEL_TABLE: file }),
});
const TABLE = writeTable("table.json", JSON.stringify({
  defaultModel: "house-model",
  aliases: { opus: "anthropic/claude-opus-5-5", swift: "openai/gpt-example", quill: "quill" },
  tiers: { cheap: "house-model", strong: "swift" },
  providers: { "my-server": "house" },
}));

test("with a table, aliases, tiers and host provider names resolve, and a tier beside its own target is admitted", () => {
  const door = validate({ name: "names", nodes: [
    { id: "by_alias", type: "agent", goal: "g", model: "swift" },
    { id: "by_tier", type: "agent", goal: "g", model: "cheap" },
    { id: "by_tier_chain", type: "agent", goal: "g", model: "strong" },
    { id: "by_provider_name", type: "agent", goal: "g", model: "house-model", provider: "my-server" },
    { id: "by_alias_pin", type: "agent", goal: "g", model: "opus", provider: "anthropic" },
    { id: "by_pair", type: "agent", goal: "g", model: "house-model", tier: "cheap" },
  ] }, tableEnv(TABLE));
  assert.ok(door.ok, `refused: ${door.ok ? "" : JSON.stringify(door.errors)}`);
  const routes = door.ok ? door.resolvedRoutes : {};
  assert.deepEqual(routes["by_alias" as never], { requested: { provider: null, model: "swift" }, resolved: { provider: "openai", model: "gpt-example" } });
  assert.deepEqual(routes["by_tier" as never], { requested: { provider: null, model: "cheap" }, resolved: { provider: null, model: "house-model" } });
  assert.deepEqual(routes["by_tier_chain" as never], { requested: { provider: null, model: "strong" }, resolved: { provider: "openai", model: "gpt-example" } });
  assert.deepEqual(routes["by_provider_name" as never], { requested: { provider: "my-server", model: "house-model" }, resolved: { provider: "house", model: "house-model" } });
  assert.deepEqual(routes["by_alias_pin" as never], { requested: { provider: "anthropic", model: "opus" }, resolved: { provider: "anthropic", model: "claude-opus-5-5" } });
  assert.deepEqual(routes["by_pair" as never], { requested: { provider: null, model: "house-model" }, resolved: { provider: null, model: "house-model" } });
});

test("a tier beside another model is refused naming the tiers, and an unknown name names the table's names", () => {
  const mismatch = validate({ name: "m", nodes: [{ id: "one", type: "agent", goal: "g", model: "swift", tier: "cheap" }] }, tableEnv(TABLE));
  assert.deepEqual(mismatch.ok ? [] : mismatch.errors.map((row) => [row.node, row.field]), [["one", "tier"]]);
  assert.ok(!mismatch.ok && mismatch.errors[0]?.msg.startsWith("tier 'cheap' rides beside model 'swift' — a tier is a route selector"), mismatch.ok ? "" : mismatch.errors[0]?.msg);
  assert.ok(!mismatch.ok && mismatch.errors[0]?.msg.endsWith("Tiers: ['cheap', 'strong']"), mismatch.ok ? "" : mismatch.errors[0]?.msg);
  const typo = validate({ name: "m", nodes: [{ id: "one", type: "agent", goal: "g", model: "qwen5" }] }, tableEnv(TABLE));
  assert.deepEqual(typo.ok ? [] : typo.errors.map((row) => [row.node, row.field]), [["one", "model"]]);
  assert.equal(!typo.ok && typo.errors[0]?.msg,
    "node 'one': unknown model 'qwen5' — not a tier, alias, or provider/model id; a model is named <provider>/<model>, and short names come from the file that WEEF_MODEL_TABLE names; tiers: ['cheap', 'strong']; aliases: ['house-model', 'opus', 'quill', 'swift']");
  const bare = validate({ name: "m", nodes: [{ id: "one", type: "agent", goal: "g", model: "swift" }] }, tableEnv(undefined));
  assert.equal(!bare.ok && bare.errors[0]?.msg,
    "node 'one': unknown model 'swift' — not a tier, alias, or provider/model id; a model is named <provider>/<model>, and short names come from the file that WEEF_MODEL_TABLE names");
});

test("the model floor is measured at the route a name resolves to, the graph's and the table's", () => {
  const policy = validate({ name: "floor", model_policy: { forbidden_models: ["house-model", "openai/gpt-example"] }, nodes: [
    { id: "by_tier", type: "agent", goal: "g", model: "cheap" },
    { id: "by_alias", type: "agent", goal: "g", model: "swift" },
  ] }, tableEnv(TABLE));
  assert.deepEqual(policy.ok ? [] : policy.errors.map((row) => [row.node, row.field, row.msg]), [
    ["by_tier", "model", "model policy: node by_tier resolves to forbidden model 'house-model'"],
    ["by_alias", "model", "model policy: node by_alias resolves to forbidden model 'gpt-example'"],
  ]);
  const seated = writeTable("floor-table.json", JSON.stringify({ tiers: { cheap: "house-model" }, forbiddenModels: ["house-model"] }));
  const floor = validate({ name: "seat-floor", nodes: [{ id: "one", type: "agent", goal: "g", model: "cheap" }] }, tableEnv(seated));
  assert.deepEqual(floor.ok ? [] : floor.errors.map((row) => [row.node, row.field, row.msg]),
    [["one", "model", "model policy: node one resolves to forbidden model 'house-model'"]]);
});

test("a table the host named but cannot read is thrown in one line, not answered with an empty table", () => {
  const gone = join(TABLE_DIR, "gone.json");
  const bad = writeTable("bad.json", "{");
  const list = writeTable("list.json", "[]");
  for (const [file, tail] of [[gone, "is not readable JSON"], [bad, "is not readable JSON"], [list, "does not hold one JSON object"]] as const) {
    assert.throws(() => seatModelTable({ WEEF_MODEL_TABLE: file }), (error: unknown) =>
      error instanceof Error && /^WEEF_MODEL_TABLE names .*\/(?:gone|bad|list)\.json, /u.test(error.message) && error.message.endsWith(tail),
    JSON.stringify(file));
  }
});
