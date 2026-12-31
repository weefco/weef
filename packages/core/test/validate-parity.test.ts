import { strict as assert } from "node:assert";
import { test } from "node:test";
import { diffOne } from "../../../parity/validate-diff.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { MAX_GRAPH_BYTES } from "../src/grammar/errors.ts";

const env = corpusEnv({
  argvStableRoots: ["/srv/wf-stable"],
  residency: { residentFiles: [], realpaths: {}, linkedWorktrees: [] },
});
const graph = { name: "g", nodes: [{ id: "a", type: "agent", goal: "x", after: "not-a-list" }] };
/** A document the validator accepts: for the exit-2 probes, only the byte length may save it. */
const acceptedGraph = { name: "g", nodes: [{ id: "a", type: "agent", goal: "x" }] };

test("diffOne: an extra row on our side fails", () => {
  const rec = diffOne("sha-extra", { ok: true, errors: [] }, graph, env);
  assert.equal(rec.agree, false);
  assert.equal(rec.acceptMismatch, true);
  assert.deepEqual(rec.mineOnly.map((r) => r.field), ["after"]);
});

test("diffOne: a row the reference emitted and we did not fails", () => {
  const rec = diffOne(
    "sha-missing",
    { ok: false, errors: [{ node: "g", field: "wake_tier", msg: "wake_tier 'loud' invalid" }] },
    { name: "g", nodes: [{ id: "g", type: "agent", goal: "go", wake_tier: "full" }] },
    env,
  );
  assert.equal(rec.agree, false);
  assert.deepEqual(rec.refOnly.map((r) => r.field), ["wake_tier"]);
});

test("diffOne: a refusal cannot pass a warning probe that only asks for an advisory row", () => {
  const rec = diffOne(
    "sha-warn",
    { ok: true, errors: [], warnings: [{ node: "a", field: "max_turns", msg: "advisory" }] },
    graph,
    env,
    { compare: "warnings" },
  );
  assert.equal(rec.agree, false);
  assert.equal(rec.acceptMismatch, true);
});

test("diffOne: an exit-2 record agrees with a refusal, and with an acceptance only past the ceiling", () => {
  const refused = diffOne("sha-exit2", {}, "{ not json", env, { compare: "refused" });
  assert.equal(refused.agree, true);
  const accepted = diffOne("sha-exit2-accepted", null, acceptedGraph, env, { compare: "refused", bytes: 64 });
  assert.equal(accepted.agree, false);
  const oversize = diffOne("sha-exit2-oversize", null, acceptedGraph, env, { compare: "refused", bytes: MAX_GRAPH_BYTES + 1 });
  assert.equal(oversize.agree, true);
});

test("diffOne: a pair we emit more times than the reference fails, on the count alone", () => {
  const twoRows = { name: "t", nodes: [{ id: "a", type: "agent", goal: "g" }, { id: "g", type: "gate", after: ["a"], rework: { to: "a" } }] };
  const row = { node: "g", field: "rework", msg: "rework is agent-only" };
  const both = diffOne("count-both", { ok: false, errors: [row, { ...row, msg: "unknown key" }] }, twoRows, env);
  assert.equal(both.agree, true, "the reference's own two rows for one field are not our problem");
  assert.deepEqual(both.doubled, []);

  const once = diffOne("count-once", { ok: false, errors: [row] }, twoRows, env);
  assert.equal(once.agree, false, "a pair we print twice and the reference once is a mismatch");
  assert.deepEqual(once.mineOnly, [], "the pair is on both sides; only the count differs, which mineOnly cannot see");
  assert.equal(once.doubled.length, 1);
  assert.equal(once.doubled[0]?.field, "rework");
  assert.deepEqual([once.doubled[0]?.mine, once.doubled[0]?.ref], [2, 1]);
});

test("diffOne: a pair the reference prints twice and we print once fails too", () => {
  const wake = { name: "t", nodes: [{ id: "a", type: "agent", goal: "g", wake_tier: "loud" }] };
  const pair = { node: "a", field: "wake_tier" };
  const once = diffOne("under", { ok: false, errors: [{ ...pair, msg: "wake_tier 'loud' invalid: ..." }] }, wake, env);
  assert.deepEqual(once.doubled, [], "one row each side: the counts agree");

  const twice = diffOne(
    "under",
    { ok: false, errors: [{ ...pair, msg: "wake_tier 'loud' invalid: ..." }, { ...pair, msg: "wake_tier must be a tier" }] },
    wake,
    env,
  );
  assert.equal(twice.agree, false, "under-emission of a pair the reference double-reports is a mismatch");
  assert.deepEqual([twice.refOnly.length, twice.mineOnly.length], [0, 0], "the pair is on both sides; only the count differs");
  assert.equal(twice.doubled.length, 1);
  assert.deepEqual([twice.doubled[0]?.mine, twice.doubled[0]?.ref], [1, 2]);
});

