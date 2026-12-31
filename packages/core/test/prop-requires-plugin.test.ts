// The release string in `requires_plugin` names no verdict: weef judges a graph by the keys and values it
// uses. Rewriting it to any well-formed 2.x version leaves both the validate and the launch verdict
// unchanged, and a key weef does not serve is refused by its own row whatever the version says.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { validate } from "../src/grammar/validate.ts";
import { open, type Opening } from "../src/index.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { canonical, gauntletCase, mutateDoc, rng } from "./support/gen.ts";
import { agent, NO_FILES } from "./support/simulate.ts";

const VERSIONS = ["2.8.1", "2.9.0", "2.9.4", "2.10.0", "2.10.3"] as const;
const SEED = 20261231;
const ENV = corpusEnv();
const OPENING: Opening = { env: ENV, model: { provider: "test", modelId: "test" }, runDir: "/run" };
const HOST = { nowMs: 0, draw: () => 0, files: NO_FILES };

type Row = { readonly node: unknown; readonly field: string; readonly msg: string };
const rowKey = (rows: readonly Row[]): string =>
  rows.map((row) => JSON.stringify([row.node, row.field, row.msg])).sort().join("\n");

/** A verdict as one comparable string: row order is not part of the contract, row content is. */
function validateVerdict(doc: JsonObject): string {
  const judged = validate(doc, ENV);
  return judged.ok ? "accepted" : `refused\n${rowKey(judged.errors)}`;
}
function launchVerdict(doc: JsonObject): string {
  const opened = open(doc, OPENING, HOST);
  return "run" in opened ? "accepted" : `refused ${opened.refused.errorType}\n${rowKey(opened.refused.errors)}`;
}
const declared = (doc: JsonObject, version: string): JsonObject => ({ ...structuredClone(doc), requires_plugin: version });

test("a graph's validate and launch verdicts ignore the release its requires_plugin names", () => {
  const r = rng(SEED);
  const docs: JsonObject[] = [];
  for (let i = 0; i < 20; i += 1) docs.push(gauntletCase(r.int(2 ** 32), 3 + r.int(10)).graph);
  for (let i = 0; i < 10; i += 1) {
    const { graph } = gauntletCase(r.int(2 ** 32), 3 + r.int(10));
    docs.push(mutateDoc(r, graph));
  }
  let accepted = 0;
  for (const doc of docs) {
    const first = validateVerdict(declared(doc, VERSIONS[0]));
    if (first === "accepted") accepted += 1;
    const base = { validate: first, launch: launchVerdict(declared(doc, VERSIONS[0])) };
    for (const version of VERSIONS.slice(1)) {
      const candidate = { validate: validateVerdict(declared(doc, version)), launch: launchVerdict(declared(doc, version)) };
      assert.deepEqual(candidate, base,
        `requires_plugin ${version} changed the verdict (seed ${String(SEED)}):\n${canonical(doc)}`);
    }
  }
  assert.ok(accepted > 0, `no generated document validated, so the property checked only refusals (seed ${String(SEED)})`);

  const lacks: readonly (readonly [string, JsonObject, string, string])[] = [
    ["fanout.quorum_mode", { name: "lacks", nodes: [agent("f", { goal: "do {item}", fanout: { items: ["a", "b"], goal: "do {item}", quorum_mode: "settle" } })] }, "f", "fanout.quorum_mode"],
    ["meta in when", { name: "lacks", nodes: [agent("a"), agent("b", { after: ["a"], when: "meta.a.served_model == 'x'" })] }, "b", "when"],
  ];
  for (const [why, graph, node, field] of lacks) {
    for (const version of VERSIONS) {
      const doc = declared(graph, version);
      const judged = validate(doc, ENV);
      assert.equal(judged.ok, false, `${why}: accepted at ${version}`);
      if (judged.ok) continue;
      assert.ok(judged.errors.some((row) => row.node === node && row.field === field),
        `${why}: no row naming ${field} at ${version}: ${rowKey(judged.errors)}`);
      assert.ok(!judged.errors.some((row) => row.field === "requires_plugin"),
        `${why}: blamed the release at ${version}: ${rowKey(judged.errors)}`);
      const opened = open(doc, OPENING, HOST);
      assert.ok("refused" in opened, `${why}: launched at ${version}`);
      if (!("refused" in opened)) continue;
      assert.ok(opened.refused.errors.some((row) => row.node === node && row.field === field),
        `${why}: launch refusal named no ${field} row at ${version}: ${rowKey(opened.refused.errors)}`);
      assert.ok(!opened.refused.errors.some((row) => row.field === "requires_plugin"),
        `${why}: launch refusal blamed the release at ${version}: ${rowKey(opened.refused.errors)}`);
    }
  }
});
