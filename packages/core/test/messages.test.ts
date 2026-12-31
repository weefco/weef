// What weef says through its entry points, and each refusal names only what weef reads or gives.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import type { ModelCatalog, ValidateEnv } from "../src/grammar/env.ts";
import { hostEnv, parseGraph, validate } from "../src/index.ts";
import { comesBack } from "../src/engine/run-step.ts";
import { asRunRecords, decodeWave, liveChildOf, spawnKeyOf, type RunWave } from "../src/engine/run-state.ts";
import { wireStamps } from "../src/engine/fingerprint.ts";
import { nodeId } from "../src/grammar/wire.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { ladderVerdict, simulate, typedGraph, type MemoryStore, type TapeEntry } from "./support/simulate.ts";

const START_MS = 1_700_000_000_000;

test("a step whose inputs exceed the budget is told to narrow its inputs, and no variable is named", () => {
  const faces = "😀".repeat(7_900);
  const heads = Array.from({ length: 26 }, (_v, at) => `e${String(at)}`);
  const nodes: JsonObject[] = [
    ...heads.map((id): JsonObject => ({ id, type: "echo", output: { faces } })),
    { id: "reads", type: "agent", goal: "g", after: heads },
  ];
  const agents: Record<string, TapeEntry> = { reads: { answer: { n: 1 } } };
  const { graph, wire } = typedGraph({ name: "messages", nodes });
  const store: MemoryStore = { children: [] };
  const { trace } = simulate({ name: "messages", graph, wire, script: { node_timeout: 60, agents }, trace: {} }, START_MS, store);
  const rows = trace["nodes"] as Record<string, Record<string, unknown>>;
  const error = String(rows["reads"]?.["error"] ?? "");
  assert.match(error, /^inputs: assembled 20\d{4} chars exceeds the 200000-char input budget \(largest block /u);
  assert.match(error, /chars\); narrow the node's inputs$/u);
  assert.doesNotMatch(error, /WORKFLOW_INPUTS_BUDGET|budgetChars/u);
});

test("a graph file too large is refused with its name and the ceiling", () => {
  const parsed = parseGraph("graph.json", " ".repeat(1_048_577));
  assert.ok("refused" in parsed);
  assert.equal(parsed.refused.errorType, "graph_unreadable");
  assert.equal(parsed.refused.error, "the graph file graph.json exceeds 1048576 bytes");
  assert.ok("graph" in parseGraph("graph.json", "{}"));
});

test("a refusal about a stored checkpoint names the checkpoint and carries no wof.run prefix", () => {
  const { graph, wire } = typedGraph({ name: "checkpoint", nodes: [{ id: "a", type: "echo", output: 1 }, { id: "e", type: "echo", output: 2 }] });
  const stored: RunWave = { records: {}, live: [], rows: {}, drain: {}, cells: {} };
  const empty = decodeWave(stored, graph);

  assert.throws(() => decodeWave({ ...stored, records: { a: { status: "done", errorClass: "anwsers" } } } as unknown as RunWave, graph),
    (error: Error) => {
      assert.equal(error.message, "the checkpoint holds a record of 'a' whose errorClass is not one of ours: 'anwsers'");
      return true;
    });
  assert.throws(() => asRunRecords({ records: { a: 7 } } as unknown as JsonObject),
    (error: Error) => {
      assert.equal(error.message, "the checkpoint holds a record of 'a' which is no record at all: 7");
      return true;
    });
  assert.throws(() => liveChildOf(spawnKeyOf(nodeId("x"), 0), graph),
    (error: Error) => {
      assert.equal(error.message, "the checkpoint holds 'x', which the graph does not");
      return true;
    });
  assert.throws(() => liveChildOf(spawnKeyOf(nodeId("a"), 0), graph),
    (error: Error) => {
      assert.equal(error.message, "the checkpoint holds a child of 'a', a echo node, which owns none");
      return true;
    });
  assert.throws(() => wireStamps(new Map()).stored(nodeId("x")),
    (error: Error) => {
      assert.equal(error.message, "'x' has no stored node object");
      return true;
    });
  assert.throws(() => comesBack({ wave: empty, start: [], kill: [], stamps: wireStamps(wire), before: stored }, stored),
    (error: Error) => {
      assert.equal(error.message, "the planner offered no action and nothing is live");
      return true;
    });
});

test("a wall death names the declared limit, and a harvested answer names where it came from", () => {
  const dead = ladderVerdict({ death: { kind: "wall", declaredS: 60 } });
  assert.equal(dead.status, "failed");
  assert.equal(dead.error, "timeout after 60s (declared 60s, died at effective 60s)");

  const harvested = ladderVerdict({ answer: { v: 1 }, death: { kind: "wall", declaredS: 60 } });
  assert.equal(harvested.status, "partial");
  assert.equal(harvested.error, "timeout after 60s (declared 60s, died at effective 60s; answer harvested from stdout before the kill)");
  for (const outcome of [dead, harvested]) {
    assert.doesNotMatch(String(outcome.error), /grant|extend|extension/u);
  }

  const adopted = ladderVerdict({ answer: { v: 1 }, death: { kind: "wall", declaredS: 60 }, harvestSource: "workdir" });
  assert.equal(adopted.error, "timeout after 60s (declared 60s, died at effective 60s; answer harvested from workdir before the kill)");
});

const catalog = (models: Partial<ModelCatalog>): ValidateEnv => ({
  ...corpusEnv(),
  models: { defaultModel: null, aliases: {}, tiers: {}, providers: {}, forbiddenModels: [], ...models },
});

const modelRows = (model: string, env: ValidateEnv) => {
  const result = validate({ name: "m", nodes: [{ id: "a", type: "agent", goal: "g", model }] }, env);
  assert.ok(!result.ok, `the door took model '${model}'`);
  return result.errors;
};

test("an unknown model says how a model is named and names the table, and lists no empty tiers", () => {
  const msg = modelRows("qwen5", catalog({})).find((row) => row.field === "model")?.msg ?? "";
  assert.match(msg, /^node 'a': unknown model 'qwen5' — not a tier, alias, or provider\/model id; /u);
  assert.match(msg, /a model is named <provider>\/<model>, and short names come from the file that WEEF_MODEL_TABLE names$/u);
  assert.doesNotMatch(msg, /tiers:|aliases:/u);
});

test("an unknown model lists the tiers and aliases only when the table has some", () => {
  const msg = modelRows("qwen5", catalog({ aliases: { sol: "openai/gpt-6" }, tiers: { fast: "sol" } }))
    .find((row) => row.field === "model")?.msg ?? "";
  assert.match(msg, /a model is named <provider>\/<model>, and short names come from the file that WEEF_MODEL_TABLE names; tiers: \['fast'\]; aliases: \['sol'\]$/u);
});

test("an unknown model omits the list the table has none of, and keeps the other", () => {
  const aliasesOnly = modelRows("typo", catalog({ aliases: { sol: "openai/gpt-6" } })).find((row) => row.field === "model")?.msg ?? "";
  assert.match(aliasesOnly, /WEEF_MODEL_TABLE names; aliases: \['sol'\]$/u);
  assert.doesNotMatch(aliasesOnly, /tiers:/u);

  const defaultOnly = modelRows("typo", catalog({ defaultModel: "openai/gpt-6" })).find((row) => row.field === "model")?.msg ?? "";
  assert.match(defaultOnly, /WEEF_MODEL_TABLE names; aliases: \['openai\/gpt-6'\]$/u);
  assert.doesNotMatch(defaultOnly, /tiers:/u);
});

test("a dead alias speaks of the model table and not of a seat config or model.aliases", () => {
  const rows = modelRows("dead", catalog({ aliases: { dead: "" } }));
  const msg = rows.find((row) => row.field === "model")?.msg ?? "";
  assert.match(msg, /dead alias: the name resolves to nothing/u);
  assert.match(msg, /WEEF_MODEL_TABLE/u);
  assert.doesNotMatch(msg, /seat config|model\.aliases|seat's/u);
});

const argvEnv = (residentFiles: readonly string[]): ValidateEnv =>
  corpusEnv({ argvStableRoots: ["/srv/stable"], pathDirs: [], residency: { residentFiles, realpaths: {}, linkedWorktrees: [] } });

const gateRow = (argv: readonly string[], env: ValidateEnv): string => {
  const result = validate({ name: "gate", nodes: [{ id: "g", type: "gate", wait: { until_argv: argv } }] }, env);
  assert.ok(!result.ok, "the gate took a program it should refuse");
  return result.errors[0]?.msg ?? "";
};

test("a gate program under a folder that moves names the folder and the rule", () => {
  const msg = gateRow(["/srv/stable/tmp/probe.sh"], argvEnv(["/srv/stable/tmp/probe.sh"]));
  assert.match(msg, /is not resident \(volatile: folder 'tmp' on the path: a program may not sit under /u);
  assert.match(msg, /tmp, cache, workflows, because a tree that holds such a folder may move\); use a stable install root$/u);
});

test("a gate program outside the stable roots names the roots that count and the variable that adds one", () => {
  const msg = gateRow(["/etc/passwd"], argvEnv(["/etc/passwd"]));
  assert.match(msg, /is not resident \(unrooted: entrypoint resolves outside the stable install roots \[\/usr, \/bin, \/sbin, \/opt, \/srv\/stable\]; WEEF_ARGV_STABLE_ROOTS sets the ones after \/opt, as a path-separated list that replaces them\); use a stable install root$/u);
});

test("the host adds the roots WEEF_ARGV_STABLE_ROOTS names, and ignores WF_ARGV_STABLE_ROOTS", () => {
  const saved = { weef: process.env["WEEF_ARGV_STABLE_ROOTS"], wf: process.env["WF_ARGV_STABLE_ROOTS"] };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    process.env["WF_ARGV_STABLE_ROOTS"] = "/srv/old";
    delete process.env["WEEF_ARGV_STABLE_ROOTS"];
    assert.ok(!hostEnv().argvRoots.includes("/srv/old"), "the old variable still adds a root");
    process.env["WEEF_ARGV_STABLE_ROOTS"] = "/srv/new";
    assert.ok(hostEnv().argvRoots.includes("/srv/new"), "the new variable adds no root");
    delete process.env["WEEF_ARGV_STABLE_ROOTS"];
    assert.ok(!hostEnv().argvRoots.includes("/srv/new"));
  } finally {
    restore("WEEF_ARGV_STABLE_ROOTS", saved.weef);
    restore("WF_ARGV_STABLE_ROOTS", saved.wf);
  }
});
