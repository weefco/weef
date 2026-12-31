// The release floor a graph declares: weef judges a graph by the keys it uses, so any floor is
// accepted when the graph needs nothing weef lacks, and refused by the name of the key it needs
// when it does.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, open, type Opening } from "../src/index.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const opening = (serves: NonNullable<Opening["env"]["serves"]>): Opening => ({
  env: { ...hostEnv(), serves },
  model: { provider: "test", modelId: "test" },
  runDir: "/run",
});
const OPENING = opening({ read_only: true, mode: true, exec: true });
const host = { nowMs: 0, draw: () => 0, files: NO_FILES };
const later = (nodes: readonly JsonObject[], requires = "2.9.0"): JsonObject => ({ name: "later", requires_plugin: requires, nodes: [...nodes] });
const accepted = (graph: JsonObject, why: string): void => {
  const door = open(graph, OPENING, host);
  assert.ok("run" in door, `${why}: ${"refused" in door ? JSON.stringify(door.refused.errors) : ""}`);
};
const refused = (graph: JsonObject, at: Opening = OPENING): readonly { readonly node: unknown; readonly field: string; readonly msg: string }[] => {
  const door = open(graph, at, host);
  assert.ok("refused" in door, "accepted");
  return door.refused.errors;
};

const CASES: readonly (readonly [string, readonly JsonObject[]])[] = [
  ["read_only", [agent("a", { read_only: true })]],
  ["single_call", [agent("a", { mode: "single_call" })]],
  ["exec", [{ id: "x", type: "exec", argv: ["/bin/sh", "-c", "true"] }]],
  ["exec env", [{ id: "x", type: "exec", argv: ["/bin/sh", "-c", "true"], env: ["HOME"] }]],
];

test("a graph that asks for a later release and uses only what weef serves is accepted", () => {
  for (const [why, nodes] of CASES) accepted(later(nodes), why);
  accepted(later([{ id: "e", type: "echo", output: 1 }], "99.0"), "a floor above every release");
});

test("a graph that asks for a host key the host does not serve is refused by its name", () => {
  const door = open(later([agent("a", { read_only: true })]), opening({ mode: true, exec: true }), host);
  assert.ok("refused" in door, "accepted");
  assert.equal(door.refused.errorType, "host_bound_key");
  assert.deepEqual(door.refused.errors.map(({ node, field }) => [node, field]), [["a", "read_only"]]);
});

test("a graph that asks for more than weef serves is refused by the name of what it uses", () => {
  const settle = refused(later([agent("f", { goal: "do {item}", fanout: { items: ["a", "b"], goal: "do {item}", quorum_mode: "settle" } })]));
  assert.deepEqual(settle.map(({ node, field }) => [node, field]), [["f", "fanout.quorum_mode"]]);
  assert.match(settle[0]?.msg ?? "", /'settle'/u);
  const meta = refused(later([agent("a"), agent("b", { after: ["a"], when: "meta.a.served_model == 'x'" })]));
  assert.deepEqual(meta.map(({ node, field }) => [node, field]), [["b", "when"]]);
  assert.match(meta[0]?.msg ?? "", /meta\.a\.served_model/u);
});

test("a requires_plugin that is not a version is still refused by its own name", () => {
  const rows = refused(later([{ id: "e", type: "echo", output: 1 }], "latest"));
  assert.deepEqual(rows.map(({ node, field }) => [node, field]), [[null, "requires_plugin"]]);
  assert.equal(rows[0]?.msg, "requires_plugin 'latest' invalid: must be a dot-integer version string like '1.2.0'");
});
