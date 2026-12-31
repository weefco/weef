// A join keeps `after_partial` and `order_only`, on the node or through `defaults.after_partial`, and the planner applies them:
// it releases a join onto a parent that left a partial answer, blocks it when neither key says so, and the door refuses an
// `order_only` that names a step outside the join's `after`.
import test from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, JsonValue, Node } from "../src/grammar/types.ts";
import { hostEnv, validate } from "../src/index.ts";
import { gauntletCase } from "./support/gen.ts";
import { agent, simulate, typedGraph, type Script, type TapeEntry } from "./support/simulate.ts";

type Built = { [key: string]: JsonValue };
const ENV = hostEnv();
const SHAPES = 8;
/** The injected parent's partial answer carries this `n`, which the join reads through its key. */
const HALF = "half";
const HALF_N = "half-partial";
const OTHER = "@other-parent";
const OUTSIDER = "@outside-after";

/** One join option set: the keys put on the join, the graph defaults, and how the run or the door must answer. */
type Variant = {
  readonly name: string;
  readonly join?: Readonly<Record<string, JsonValue>>;
  readonly defaults?: JsonObject;
  readonly outcome: "done" | "blocked" | "refused";
  readonly field?: "after_partial" | "order_only";
};
// `after_partial` is boolean; an order_only naming the partial parent splices that edge's partial block. Every other key
// combination leaves the parent's partial answer blocking the join.
const VARIANTS: readonly Variant[] = [
  { name: "neither key", outcome: "blocked" },
  { name: "after_partial true on the join", join: { after_partial: true }, outcome: "done" },
  { name: "after_partial false on the join", join: { after_partial: false }, outcome: "blocked" },
  { name: "order_only names the partial parent", join: { order_only: [HALF] }, outcome: "done" },
  { name: "order_only is empty", join: { order_only: [] }, outcome: "blocked" },
  { name: "order_only names only a done parent", join: { order_only: [OTHER] }, outcome: "blocked" },
  { name: "defaults.after_partial true", defaults: { after_partial: true }, outcome: "done" },
  { name: "defaults.after_partial false", defaults: { after_partial: false }, outcome: "blocked" },
  { name: "defaults.after_partial true, the join says false", join: { after_partial: false }, defaults: { after_partial: true }, outcome: "blocked" },
  { name: "order_only names a step outside after", join: { order_only: [OUTSIDER] }, outcome: "refused", field: "order_only" },
  { name: "after_partial is not a boolean", join: { after_partial: "yes" }, outcome: "refused", field: "after_partial" },
];

type JoinNode = Extract<Node, { type: "join" }>;
function joinOf(nodes: readonly Node[], id: string): JoinNode {
  const found = nodes.find((node) => String(node.id) === id);
  assert.ok(found !== undefined && found.type === "join", `node ${id} typed as the join: ${JSON.stringify(found)}`);
  return found;
}

/** One seed's wf/1 document with a join whose parents include an agent scripted to die after a fenced partial answer. */
function withPartialJoin(shape: number): { readonly doc: Built; readonly joinId: string; readonly join: Built; readonly script: Script } {
  const { graph, tape } = gauntletCase(9721 + shape * 7919, 4 + (shape % 4));
  const doc = structuredClone(graph) as Built;
  const nodes = doc["nodes"] as Built[];
  // A loop and a declared effect would move step outcomes for reasons other than the join's own keys.
  for (const node of nodes) for (const key of ["rework", "consolidate", "effects"]) delete node[key];
  const join = nodes.at(-1) as Built;
  assert.equal(join["type"], "join", "the generated graph ends in a join");
  const joinId = String(join["id"]);
  const parents = ((join["after"] as JsonValue[] | undefined) ?? []).map(String);
  assert.ok(parents.length > 0, "the generated join has at least one parent");
  // `wait: "any"` may start the join once another parent is served, before this parent's partial answer exists.
  join["wait"] = "terminal";
  nodes.splice(nodes.length - 1, 0, agent(HALF));
  join["after"] = [...parents, HALF];
  join["keys"] = { half_n: `${HALF}.n` };
  const agents = structuredClone(tape["agents"] as Record<string, TapeEntry>);
  const partialReply = ["note", "```json", JSON.stringify({ n: HALF_N, verdict: "ship", items: ["i0"] }), "```"].join("\n");
  agents[HALF] = { exit: 1, reply: partialReply };
  const script: Script = {
    node_timeout: 60, concurrency: 4, item_concurrency: 8,
    agents, gates: structuredClone(tape["gates"] as Record<string, string>),
  };
  return { doc, joinId, join, script };
}

test("join: after_partial and order_only survive parsing from the node or defaults, and release or block a join behind a partial parent", () => {
  const seen: Record<string, number> = {};
  const counted = (key: string): void => { seen[key] = (seen[key] ?? 0) + 1; };
  for (let shape = 0; shape < SHAPES; shape += 1) {
    const base = withPartialJoin(shape);
    const nodes = base.doc["nodes"] as Built[];
    const parents = ((base.join["after"] as JsonValue[] | undefined) ?? []).map(String);
    const otherParent = parents.find((id) => id !== HALF) as string;
    const outsider = nodes.map((node) => String(node["id"]))
      .find((id) => id !== base.joinId && id !== HALF && !parents.includes(id)) ?? "ghost";
    for (const variant of VARIANTS) {
      const where = `shape ${String(shape)} (${variant.name})`;
      const doc = structuredClone(base.doc) as Built;
      const join = (doc["nodes"] as Built[]).find((node) => String(node["id"]) === base.joinId) as Built;
      const added: Built = {};
      for (const [key, value] of Object.entries(variant.join ?? {})) {
        added[key] = Array.isArray(value)
          ? value.map((id) => (id === OTHER ? otherParent : id === OUTSIDER ? outsider : id))
          : value;
        join[key] = added[key] as JsonValue;
      }
      if (variant.defaults !== undefined) doc["defaults"] = structuredClone(variant.defaults) as Built;

      const door = validate(doc as JsonObject, ENV);
      if (variant.outcome === "refused") {
        assert.equal(door.ok, false, `${where}: the door refuses the graph`);
        assert.ok(door.ok === false && door.errors.some((row) => String(row.node) === base.joinId && row.field === variant.field),
          `${where}: the refusal names ${String(variant.field)} on the join: ${JSON.stringify(door.ok === false ? door.errors : null)}`);
        counted(`refused:${String(variant.field)}`);
        continue;
      }
      assert.ok(door.ok !== false, `${where}: the door accepts the graph: ${JSON.stringify(door.ok === false ? door.errors.slice(0, 2) : null)}`);

      // The typed graph keeps the keys it was given: directly on the document, and after defaults are baked for a launch.
      const ownPartial = added["after_partial"];
      const defaultPartial = variant.defaults?.["after_partial"];
      const expectedPartial = ownPartial !== undefined ? ownPartial : defaultPartial;
      const orderOnly = (added["order_only"] as JsonValue[] | undefined)?.map(String);
      const expectedOrderOnly = orderOnly === undefined || orderOnly.length === 0 ? undefined : orderOnly;
      const documentJoin = joinOf(door.graph.nodes, base.joinId);
      assert.equal(documentJoin.after_partial, ownPartial, `${where}: the document's typed join keeps its own after_partial`);
      assert.deepEqual(documentJoin.order_only, expectedOrderOnly, `${where}: the document's typed join keeps its order_only`);
      const typed = typedGraph(door.baked as JsonObject);
      const bakedJoin = joinOf(typed.graph.nodes, base.joinId);
      assert.equal(bakedJoin.after_partial, expectedPartial, `${where}: the baked typed join has the effective after_partial`);
      assert.deepEqual(bakedJoin.order_only, expectedOrderOnly, `${where}: the baked typed join keeps its order_only`);

      const sim = simulate({ name: `join-property-${variant.name}-${String(shape)}`, graph: typed.graph, wire: typed.wire, trace: {}, script: base.script });
      const row = ((sim.trace["nodes"] as Record<string, JsonObject> | undefined) ?? {})[base.joinId] ?? {};
      if (variant.outcome === "done") {
        assert.equal(row["status"], "done", `${where}: the join runs on the partial parent: ${JSON.stringify(row)}`);
        assert.deepEqual(row["output"], { half_n: HALF_N }, `${where}: the join reads the partial parent's answer`);
        counted("done");
      } else {
        assert.equal(row["status"], "failed", `${where}: the join stays blocked: ${JSON.stringify(row)}`);
        assert.equal(row["error"], `blocked_by_partial_ancestor: ${HALF}`, `${where}: the block names the partial parent`);
        counted("blocked");
      }
    }
  }
  assert.ok((seen["done"] ?? 0) >= SHAPES * 3, `variants that release the join ran: ${JSON.stringify(seen)}`);
  assert.ok((seen["blocked"] ?? 0) >= SHAPES * 4, `variants that block the join ran: ${JSON.stringify(seen)}`);
  assert.equal(seen["refused:order_only"], SHAPES, "the outside-after refusal ran at every shape");
  assert.equal(seen["refused:after_partial"], SHAPES, "the wrong-type refusal ran at every shape");
  console.log(`prop-join-after-partial: ${String(SHAPES)} shapes x ${String(VARIANTS.length)} join option sets`);
});
