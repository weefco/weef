// A node id may hold dots. A path (`when`, `inputs`, `items_from`, join `keys`) whose beginning fits two nodes is
// refused at the door, naming both; a path that fits one longer id reads that node. A key of `requires` is an id.
import assert from "node:assert/strict";
import test from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { simulate, typedGraph, agent } from "./support/simulate.ts";

const env = corpusEnv();

const AMBIGUOUS: readonly (readonly [string, JsonObject])[] = [
  ["when", { id: "c", type: "agent", goal: "g", after: ["a", "a.b"], when: "out.a.b.x == 1", skip_ok: true }],
  ["inputs", { id: "c", type: "agent", goal: "g", after: ["a", "a.b"], inputs: ["a.b.x"] }],
  ["items_from", { id: "c", type: "agent", goal: "g {item}", after: ["a", "a.b"], fanout: { items_from: "a.b.items", goal: "do {item}" } }],
];

for (const [what, c] of AMBIGUOUS) {
  test(`a ${what} ref whose beginning fits two nodes is refused, naming both`, () => {
    const graph: JsonObject = { name: "dotted", nodes: [agent("a"), agent("a.b"), c] };
    const door = validate(graph, env);
    assert.equal(door.ok, false, "the door took a ref with two readings");
    assert.ok(!door.ok);
    const row = door.errors.find((e) => String(e.field).endsWith(what));
    assert.ok(row !== undefined, JSON.stringify(door.errors));
    assert.match(row.msg, /'a'/, row.msg);
    assert.match(row.msg, /'a\.b'/, row.msg);
    assert.match(row.msg, /rename/, row.msg);
  });
}

test("a join key whose beginning fits two nodes is refused, naming both", () => {
  const join: JsonObject = { name: "dotted", nodes: [agent("a"), agent("a.b"), { id: "j", type: "join", after: ["a", "a.b"], keys: { k: "a.b.x" } }] };
  const joinDoor = validate(join, env);
  assert.equal(joinDoor.ok, false);
  assert.ok(!joinDoor.ok);
  const joinRow = joinDoor.errors.find((e) => e.field === "keys.k");
  assert.ok(joinRow !== undefined, JSON.stringify(joinDoor.errors));
  assert.match(joinRow.msg, /'a'/);
  assert.match(joinRow.msg, /'a\.b'/);
});

test("a graph with a dotted id and no shorter neighbour is accepted, and its paths read that node", () => {
  const graph: JsonObject = {
    name: "dotted",
    nodes: [
      { id: "a.b", type: "echo", output: { b: { x: 1 }, items: ["one"] } },
      { id: "c", type: "agent", goal: "g", after: ["a.b"], when: "out.a.b.b.x == 1", inputs: ["a.b.b.x"] },
      agent("f", { after: ["a.b"], fanout: { items_from: "a.b.items", goal: "do {item}", quorum_mode: "all" } }),
      { id: "j", type: "join", after: ["c", "f"], keys: { k: "a.b.b.x" } },
    ],
  };
  const door = validate(graph, env);
  assert.ok(door.ok, door.ok ? "" : JSON.stringify(door.errors));

  const { records } = simulate({
    name: "dotted", ...typedGraph(graph), trace: {},
    script: { agents: { "c#0": { answer: { ok: true } }, "f#0": { answer: { ok: true } }, "*": { answer: { ok: true } } } },
  });
  const join = records.get("j" as never) as { output?: Record<string, unknown> } | undefined;
  assert.deepEqual(join?.output?.["k" as never], 1);
});

test("a step fold.1 beside the consolidate step fold is refused, since both own work/fold.1", () => {
  const graph: JsonObject = {
    name: "dotted",
    nodes: [
      agent("fan", { fanout: { items: ["p", "q"], goal: "do {item}", quorum_mode: "all" } }),
      agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
      agent("fold.1"),
    ],
  };
  const door = validate(graph, env);
  assert.equal(door.ok, false, "the door took a step that shares work/fold.1 with a consolidate batch");
  assert.ok(!door.ok);
  const row = door.errors.find((e) => e.node === "fold.1" && e.field === "id");
  assert.ok(row !== undefined, JSON.stringify(door.errors));
  assert.match(row.msg, /'fold'/, row.msg);
});

test("a graph whose dot-bearing ids have no shorter neighbour beside them is untouched", () => {
  const graph: JsonObject = {
    name: "dotted",
    nodes: [agent("a"), agent("a.b"), agent("c", { after: ["a"], when: "out.a.v == 1", skip_ok: true })],
  };
  const door = validate(graph, env);
  assert.ok(door.ok, door.ok ? "" : JSON.stringify(door.errors));
});

test("a key of requires is the id of one node, also when another id begins the same", () => {
  const graph = (requires: JsonObject): JsonObject => ({
    name: "dotted",
    nodes: [
      { id: "a", type: "echo", output: { b: { x: 1 } } }, { id: "a.b", type: "echo", output: { y: 1 } },
      agent("c", { after: ["a", "a.b"], requires }),
    ],
  });
  const stateOf = (requires: JsonObject): unknown => {
    const door = validate(graph(requires), env);
    assert.ok(door.ok, door.ok ? "" : JSON.stringify(door.errors));
    const { records } = simulate({ name: "dotted", ...typedGraph(graph(requires)), trace: {}, script: { agents: { "*": { answer: { ok: true } } } } });
    return (records.get("c" as never) as { status?: string } | undefined)?.status;
  };
  assert.deepEqual([stateOf({ a: ["b.x"] }), stateOf({ "a.b": ["y"] }), stateOf({ a: ["b.y"] })], ["done", "done", "failed"]);
});

test("a node that depends on a.b is not said to depend on the on_exit step a", () => {
  const graph: JsonObject = {
    name: "dotted",
    on_exit: "a",
    nodes: [
      agent("a"),
      agent("a.b"),
      agent("c", { after: ["a.b"], inputs: ["a.b.v"] }),
    ],
  };
  const door = validate(graph, env);
  assert.equal(door.ok, false);
  assert.ok(!door.ok);
  assert.ok(door.errors.some((e) => e.field === "inputs"), JSON.stringify(door.errors));
  assert.ok(!door.errors.some((e) => e.field === "on_exit"), JSON.stringify(door.errors));
});

test("a when ref to a lone dotted id is checked against that node's schema", () => {
  const graph: JsonObject = {
    name: "dotted",
    nodes: [
      agent("a.b", { schema: { type: "object", properties: { x: { type: "number" } } } }),
      agent("c", { after: ["a.b"], when: "out.a.b.y == 1", skip_ok: true }),
    ],
  };
  const door = validate(graph, env);
  assert.ok(door.ok, door.ok ? "" : JSON.stringify(door.errors));
  const warn = door.warnings.find((w) => typeof w !== "string" && w.field === "when");
  assert.ok(warn !== undefined && typeof warn !== "string", JSON.stringify(door.warnings));
  assert.match(warn.msg, /'a\.b'/);
});
