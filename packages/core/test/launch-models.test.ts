import assert from "node:assert/strict";
import { test } from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { open, want } from "../src/run.ts";

const env = {
  ...corpusEnv({ pathDirs: [] }),
  models: {
    defaultModel: null, forbiddenModels: ["zeta/banned-3"], providers: {},
    aliases: { big: "acme/large-1", other: "zeta/small-2", banned: "zeta/banned-3" },
    tiers: { quick: "acme/mini-1", chained: "other" },
  },
};

const present = (block: JsonObject): JsonObject => Object.fromEntries(Object.entries(block).filter(([, value]) => value !== null));

/** What the one step of `graph` stores and is launched with, a null counting as absent, or the rows that refuse it, without
 *  the words that say `params` made the graph. */
function launched(graph: JsonObject, runContext?: JsonObject): unknown {
  const files = { read: () => undefined } as never;
  const opened = open(graph, { env, runDir: "/r", model: { provider: "seat", modelId: "m" }, args: runContext ? { runContext } : {} },
    { nowMs: 0, draw: () => 0, files });
  if ("refused" in opened) return opened.refused.errors.map((row) => ({ ...row, msg: row.msg.replace("materialized graph invalid: ", "") }));
  const [node] = opened.run.launch.graph["nodes"] as JsonObject[];
  return { node: present(node as JsonObject), launch: want(opened.run).prompts[0]?.launch };
}

const OWN: JsonObject[] = [{}, { model: "big" }, { model: "quick" }, { model: "big", provider: "acme" }];
const DEFAULTS: JsonObject[] = [{}, { model: "other" }, { model: "other", provider: "acme" }];
const PATCHES: JsonObject[] = ["big", "other", "quick", "chained", "banned", "unheard", "zeta/small-2"]
  .flatMap((model) => [{ model }, { model, provider: "zeta" }]);

/** One step launched twice: `patch` applied by `params`, and written into it by hand. */
function bothWays(own: JsonObject, patch: JsonObject, from: JsonObject): void {
  const step = { id: "s", type: "agent", goal: "own" };
  const patched = {
    name: "g", defaults: { ...from, reasoning: "high" }, params: { mode: { kind: "tune", domain: ["p", "q"], default: "p" } },
    nodes: [{ ...step, ...own, by: { mode: { q: patch } } }],
  };
  const written = { name: "g", defaults: from, nodes: [present({ ...step, ...own, reasoning: "high", ...patch })] };
  assert.deepEqual(launched(patched, { mode: "q" }), launched(written), JSON.stringify({ own, patch, from }));
}

test("a step patched by params launches as the same step written by hand", () => {
  for (const own of OWN) for (const route of [{}, ...PATCHES]) for (const from of DEFAULTS) for (const reasoning of [{}, { reasoning: null }, { reasoning: "low" }]) {
    bothWays(own, { goal: "patched", ...route, ...reasoning }, from);
  }
});

test("a tier beside a model from `defaults` is no conflict, with params or without", () => {
  for (const from of DEFAULTS) bothWays({ tier: "quick" }, { goal: "patched" }, from);
});

test("a step that declines its time limit with a null has the default shape's 1500 s", () => {
  const step = { id: "s", type: "agent", goal: "own" };
  const params = { mode: { kind: "tune", domain: ["p", "q"], default: "p" } };
  const cases: readonly (readonly [JsonObject, string?])[] = [
    [{ nodes: [step] }],
    [{ nodes: [{ ...step, timeout: null }] }],
    [{ defaults: { timeout: null }, nodes: [step] }],
    [{ params, nodes: [{ ...step, timeout: 9, by: { mode: { q: { timeout: null } } } }] }, "q"],
  ];
  for (const [graph, mode] of cases) {
    const { launch } = launched({ name: "g", ...graph }, mode === undefined ? undefined : { mode }) as { readonly launch?: { readonly wallS: number } };
    assert.equal(launch?.wallS, 1500, JSON.stringify(graph));
  }
});
