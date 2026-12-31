import assert from "node:assert/strict";
import { test } from "node:test";
import { pyList, pyRepr } from "../src/json.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";
import { AGENT_KEYS, FANOUT_KEYS, GRAPH_KEYS, GRAPH_RETRY_KEYS } from "../src/grammar/parse.ts";
import { WAIT_KEYS } from "../src/grammar/types.ts";
import { jsonList } from "../src/grammar/wire.ts";
import { validate } from "../src/grammar/validate.ts";

const env: ValidateEnv = corpusEnv({
  argvStableRoots: ["/srv/wf-stable"],
  residency: { residentFiles: ["/srv/wf-stable/bin/probe"], realpaths: {}, linkedWorktrees: [] },
});

const agent = (id: string, extra: object = {}): object => ({ id, type: "agent", goal: `Do ${id}.`, ...extra });

function rows(graph: unknown): readonly string[] {
  const result = validate(graph, env);
  assert.equal(result.ok, false, "it was taken");
  return result.ok ? [] : result.errors.map(({ node, field, msg }) => `${String(node)}:${field} ${msg}`);
}

test("a near key on an agent names the one key to write, not the list", () => {
  const [row] = rows({ name: "t", nodes: [agent("a", { timout: 5 })] });
  assert.equal(row, "a:timout unknown key 'timout' for an agent: did you mean 'timeout'?");
  assert.ok(!row?.includes("allowed"));
});

test("a far key on an agent keeps the full list", () => {
  const [row] = rows({ name: "t", nodes: [agent("a", { zzzz: 5 })] });
  assert.equal(row, `a:zzzz unknown key for a node of type agent; allowed: ${jsonList([...AGENT_KEYS].sort())}`);
});

test("two equally near keys pick the same one every time", () => {
  const [row] = rows({ name: "t", nodes: [agent("a", { oil: 5 })] });
  assert.equal(row, "a:oil unknown key 'oil' for an agent: did you mean 'profile'?");
  const [idby] = rows({ name: "t", nodes: [agent("a", { idby: 5 })] });
  assert.equal(idby, "a:idby unknown key 'idby' for an agent: did you mean 'id'?");
});

test("a near key of the graph names the nearest key, a far key keeps the list, and a tie picks one", () => {
  const near = rows({ name: "t", nodes: [agent("a")], descripton: "x" });
  assert.deepEqual(near, ["null:descripton unknown key 'descripton' for the graph: did you mean 'description'?"]);
  const far = rows({ name: "t", nodes: [agent("a")], zzzz: "x" });
  assert.deepEqual(far, [`null:zzzz unknown graph key; allowed: ${pyList([...GRAPH_KEYS].sort())}`]);
  const tie = rows({ name: "t", nodes: [agent("a")], ulet: "x" });
  assert.deepEqual(tie, ["null:ulet unknown key 'ulet' for the graph: did you mean 'result'?"]);
  const [nould] = rows({ name: "t", nodes: [agent("a")], nodults: "x" });
  assert.equal(nould, "null:nodults unknown key 'nodults' for the graph: did you mean 'nodes'?");
});

test("a near key of fanout names items, a far key keeps the list, and a tie picks one", () => {
  const near = rows({ name: "t", nodes: [agent("a", { fanout: { items: ["x"], itmes: 1 } })] });
  assert.deepEqual(near, ["a:fanout.itmes unknown key 'itmes' for fanout: did you mean 'items'?"]);
  const far = rows({ name: "t", nodes: [agent("a", { fanout: { items: ["x"], zzzz: 1 } })] });
  assert.deepEqual(far, [`a:fanout.zzzz unknown key; allowed: ${jsonList([...FANOUT_KEYS].sort())}`]);
  const tie = rows({ name: "t", nodes: [agent("a", { fanout: { items: ["x"], lchedar: 1 } })] });
  assert.deepEqual(tie, ["a:fanout.lchedar unknown key 'lchedar' for fanout: did you mean 'schema'?"]);
  const [schorum] = rows({ name: "t", nodes: [agent("a", { fanout: { items: ["x"], schorum: 1 } })] });
  assert.equal(schorum, "a:fanout.schorum unknown key 'schorum' for fanout: did you mean 'schema'?");
});

test("a near key of wait names timeout_s, and a far key keeps the list", () => {
  const near = rows({ name: "t", nodes: [agent("a"), { id: "g", type: "gate", after: ["a"], wait: { wait_s: 60, timout_s: 1 } }] });
  assert.deepEqual(near, ["g:wait.timout_s gate node wait: unknown key 'timout_s' for a wait: did you mean 'timeout_s'?"]);
  const far = rows({ name: "t", nodes: [agent("a"), { id: "g", type: "gate", after: ["a"], wait: { wait_s: 60, zzzz: 1 } }] });
  assert.deepEqual(far, [`g:wait.zzzz gate node wait: unknown key 1; allowed: ${JSON.stringify([...WAIT_KEYS].sort())}`]);
});

test("two equally near keys of wait pick the same one every time", () => {
  const [row] = rows({ name: "t", nodes: [agent("a"), { id: "g", type: "gate", after: ["a"], wait: { wait_s: 60, tit_ds: 1 } }] });
  assert.equal(row, "g:wait.tit_ds gate node wait: unknown key 'tit_ds' for a wait: did you mean 'wait_s'?");
  const [tiit] = rows({ name: "t", nodes: [agent("a"), { id: "g", type: "gate", after: ["a"], wait: { wait_s: 60, tiit_s: 1 } }] });
  assert.equal(tiit, "g:wait.tiit_s gate node wait: unknown key 'tiit_s' for a wait: did you mean 'wait_s'?");
});

test("a near key of retry on a node and on the graph names the nearest, and a far key keeps the shape or list", () => {
  const nodeNear = rows({ name: "t", nodes: [agent("a", { retry: { transent: 1 } })] });
  assert.deepEqual(nodeNear, ["a:retry unknown key 'transent' for retry: did you mean 'transient'?"]);
  const nodeFar = rows({ name: "t", nodes: [agent("a", { retry: { zzzz: 1 } })] });
  assert.deepEqual(nodeFar, [`a:retry retry ${pyRepr({ zzzz: 1 })} invalid: an object with optional integer keys ${jsonList(["bounded", "transient"])}, each within its own bound {"bounded": 8, "transient": 8} (0 disables that ladder; transient = api_calls==0 re-spawns, bounded = resume re-drive after a progressed death)`]);
  const graphNear = rows({ name: "t", nodes: [agent("a")], retry: { mod: "wall" } });
  assert.deepEqual(graphNear, ["null:retry unknown key 'mod' for retry: did you mean 'mode'?"]);
  const graphFar = rows({ name: "t", nodes: [agent("a")], retry: { zzzz: 1 } });
  assert.deepEqual(graphFar, [`null:retry unknown key; allowed: ${pyList([...GRAPH_RETRY_KEYS].sort())}`]);
});

test("a near key of rework names max_iters, and a far key keeps the shape message", () => {
  const near = rows({ name: "t", nodes: [agent("a"), agent("b", { after: ["a"], rework: { to: "a", max_iter: 2 } })] });
  assert.deepEqual(near, ["b:rework unknown key 'max_iter' for rework: did you mean 'max_iters'?"]);
  const far = rows({ name: "t", nodes: [agent("a"), agent("b", { after: ["a"], rework: { to: "a", zzzz: 2 } })] });
  assert.deepEqual(far, ["b:rework rework must be {to, max_iters?} — `to` names the node the verdict sends work back to"]);
});

test("a key that belongs to another step or to the graph is no typo, and keeps the list", () => {
  const [when] = rows({ name: "t", nodes: [agent("a"), { id: "e", type: "echo", after: ["a"], output: {}, when: "out.a.ok" }] });
  assert.match(String(when), /^e:when unknown key for a node of type echo; allowed: \[/u);
  const [tier] = rows({ name: "t", nodes: [agent("a"), { id: "g", type: "gate", after: ["a"], question: "Go on?", options: ["yes"], tier: "frontier" }] });
  assert.match(String(tier), /allowed: .*"wake_tier"/u, "the list has the right key, and the nearest would have been 'after'");
  assert.match(String(rows({ name: "t", nodes: [agent("a", { on_exit: "a" })] })[0]), /^a:on_exit .*allowed: \[/u);
  assert.match(String(rows({ name: "t", nodes: [agent("a")], model: "m" })[0]), /^null:model unknown graph key; allowed: /u);
  // A key of a wait is none of a step, so the near one still helps.
  assert.deepEqual(rows({ name: "t", nodes: [agent("a", { timeout_s: 5 })] }), ["a:timeout_s unknown key 'timeout_s' for an agent: did you mean 'timeout'?"]);
});

test("a graph without a mistake still passes", () => {
  const result = validate({ name: "t", nodes: [agent("a", { timeout: 60, retry: { transient: 1 } }), agent("b", { after: ["a"], rework: { to: "a", max_iters: 2 } })] }, env);
  assert.equal(result.ok, true, result.ok ? "" : JSON.stringify(result.errors));
});
