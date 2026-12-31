// The door refuses a `when` on a gate field no record of that gate can hold, and prints the ones it can.
import assert from "node:assert/strict";
import test from "node:test";
import { validate } from "../src/grammar/validate.ts";
import { materialize } from "../src/launch.ts";
import type { JsonObject, NodeId } from "../src/grammar/types.ts";
import { isJsonObject } from "../src/json.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { simulate, typedGraph } from "./support/simulate.ts";

/** What the gate's `when` finds in `out.s.n`, and what a person answers, if one does. */
type Way = { readonly n?: number; readonly answer?: string };
const OPTIONS = { options: ["yes", "no"] };
const TIMER = { wait: { wait_s: 5 } };
const CHECK = { wait: { until_argv: ["/bin/true"] } };
const BY_HAND: Way = { answer: "yes" };
const BY_ITSELF: Way = {};
const SKIPPED: Way = { n: 2 };

const GATES: readonly (readonly [string, JsonObject, readonly Way[]])[] = [
  ["a hold", { question: "go?" }, [BY_HAND]],
  ["a hold whose wait is null", { question: "go?", wait: null }, [BY_HAND]],
  ["a hold with options", { question: "go?", ...OPTIONS }, [BY_HAND]],
  ["a hold with a default and no deadline", { question: "go?", ...OPTIONS, default_option: "no" }, [BY_HAND]],
  ["a hold that answers itself", { question: "go?", ...OPTIONS, default_option: "no", hold_timeout: 5 }, [BY_HAND, BY_ITSELF]],
  ["a timer", TIMER, [BY_HAND, BY_ITSELF]],
  ["a timer with options", { ...TIMER, ...OPTIONS }, [BY_HAND, BY_ITSELF]],
  ["a check", CHECK, [BY_HAND, BY_ITSELF]],
  ["a hold that can be skipped", { question: "go?", when: "out.s.n == 1", on_skip: "pass" }, [BY_HAND, SKIPPED]],
  ["a timer that can be skipped", { ...TIMER, when: "out.s.n == 1", on_skip: "pass" }, [BY_HAND, BY_ITSELF, SKIPPED]],
];

const graphOf = (gate: JsonObject, n: number, reads: string): JsonObject => ({
  name: "gate-fields",
  nodes: [
    { id: "s", type: "echo", output: { n } },
    { id: "g", type: "gate", after: ["s"], ...gate },
    { id: "z", type: "agent", goal: "read", after: ["g"], when: `out.g.${reads} == 1`, skip_ok: true },
  ],
});

/** The keys of the gate's record once it opened this way. */
function held(gate: JsonObject, { n = 1, answer }: Way): string[] {
  const { records } = simulate({
    name: "gate-fields", ...typedGraph(graphOf(gate, n, "answer")), trace: {},
    script: { agents: { "*": { answer: {} } }, ...(answer === undefined ? {} : { gates: { g: answer } }) },
  });
  const record = records.get("g" as NodeId);
  assert.ok(record?.status === "done" && isJsonObject(record.output), `the gate did not open: ${JSON.stringify(record)}`);
  // The two keys that say which definition was skipped are the engine's own, and the door does not offer them.
  return Object.keys(record.output).filter((key) => key !== "_def" && key !== "fp_rule_version");
}

const env = corpusEnv();
for (const [name, gate, ways] of GATES) {
  test(`the fields the door offers of ${name} are the ones its records hold`, () => {
    const judged = validate(graphOf(gate, 1, "nope"), env);
    assert.ok(!judged.ok, "the door took a field no gate has");
    assert.deepEqual(judged.errors.map((row) => [row.node, row.field]), [["z", "when"]]);
    const list = /field set is closed: \[(.*?)\]/u.exec(judged.errors[0].msg)?.[1] ?? "";
    const offered = [...list.matchAll(/'([a-z_]+)'/gu)].map((found) => found[1]);
    const written = new Set(ways.flatMap((way) => held(gate, way)));
    assert.deepEqual(offered, [...written].sort());
    for (const field of written) assert.ok(validate(graphOf(gate, 1, field), env).ok, `the door refused ${field}`);
  });
}

test("a field that only a `by` patch makes possible is judged on the patched graph", () => {
  const params = { size: { kind: "tune", domain: ["small", "big"], default: "small" } };
  for (const [patch, field] of [[OPTIONS, "answer_raw"], [CHECK, "last_exit"]] as const) {
    const graph = { ...graphOf({ by: { size: { big: patch } } }, 1, field), params };
    assert.ok(validate(graph, env).ok, `the door refused ${field} before the patch was chosen`);
    assert.ok(materialize(graph, { runContext: { size: "big" } }, env).ok, `the launch refused ${field} of the patched gate`);
    const unpatched = materialize(graph, { runContext: { size: "small" } }, env);
    assert.ok(!unpatched.ok, `the launch took ${field} of a gate that never holds it`);
    assert.deepEqual(unpatched.errors.map((row) => [row.node, row.field]), [["z", "when"]]);
  }
});
