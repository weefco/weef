// Differential test for the bounded `when` language, from recorded reference cases in `fixtures/when-cases.json`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { evalWhen, parseWhen, whenRefs } from "../src/grammar/when.ts";
import { readOut } from "../src/engine/resolve.ts";
import type { JsonValue, NodeId, When } from "../src/grammar/types.ts";

type ExpectParse = { readonly ok: true } | { readonly ok: false; readonly msg: string };
type ExpectEval = { readonly kind: "value"; readonly value: boolean } | { readonly kind: "error"; readonly type: string; readonly msg: string };
type Case = {
  readonly when: string;
  readonly outputs: Readonly<Record<string, JsonValue>>;
  readonly heads: readonly string[] | null;
  readonly parse: ExpectParse;
  readonly eval?: ExpectEval;
};

const fixtures = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/when-cases.json", import.meta.url)), "utf8")) as {
  readonly generator: string;
  readonly reference: string;
  readonly cases: readonly Case[];
};

const asNode = (id: string): NodeId => id as NodeId;

test(`when parity: ${fixtures.cases.length} cases from reference ${fixtures.reference}`, () => {
  assert.ok(fixtures.cases.length >= 200, `expected at least 200 cases, got ${fixtures.cases.length}`);
  let evaluated = 0;
  for (const c of fixtures.cases) {
    const parsed = parseWhen(c.when);
    if (!c.parse.ok) {
      assert.equal(parsed.ok, false, `reference refused ${JSON.stringify(c.when)}, weef accepted it`);
      assert.ok(!("ok" in parsed && parsed.ok));
      if (parsed.ok) continue;
      assert.equal(parsed.msg, c.parse.msg, `refusal message differs for ${JSON.stringify(c.when)}`);
      continue;
    }
    assert.ok(parsed.ok, `reference accepted ${JSON.stringify(c.when)}, weef refused it: ${"msg" in parsed ? parsed.msg : ""}`);
    const want = c.heads?.map(asNode) ?? [];
    assert.deepEqual(whenRefs(parsed.when).map((r) => r.head), want, `head list differs for ${JSON.stringify(c.when)}`);
    const got = evalWhen(parsed.when, readOut(new Map(Object.entries(c.outputs) as [NodeId, JsonValue][]), new Set(), new Set()));
    const wantEval = c.eval;
    assert.ok(wantEval !== undefined, `fixture has no eval for ${JSON.stringify(c.when)}`);
    if (wantEval.kind === "value") {
      assert.deepEqual(got, { kind: "value", value: wantEval.value }, `value differs for ${JSON.stringify(c.when)}`);
    } else {
      assert.deepEqual(got, { kind: "error", msg: wantEval.msg }, `error differs for ${JSON.stringify(c.when)}`);
    }
    evaluated += 1;
  }
  assert.ok(evaluated >= 150, `only ${evaluated} cases reached evaluation`);
});

test("when AST: a parenthesized expression is a legal comparison operand", () => {
  const parsed = parseWhen("1 == (out.a.ok or out.b.ok)");
  assert.ok(parsed.ok);
  const cmp: When = parsed.when;
  if (cmp.kind !== "cmp") assert.fail(`expected a cmp node, got ${cmp.kind}`);
  assert.equal(cmp.left.kind, "lit");
  assert.equal(cmp.right.kind, "or");
  assert.deepEqual(whenRefs(cmp).map((r) => r.head), [asNode("a"), asNode("b")]);
  assert.deepEqual(evalWhen(cmp, readOut(new Map([[asNode("a"), { ok: false } as JsonValue]]), new Set(), new Set())), { kind: "value", value: false });
});

test("when AST: bare `out` is the outputs map, `out.` is the empty head", () => {
  const bare = parseWhen("out");
  assert.ok(bare.ok);
  assert.deepEqual(bare.when, { kind: "outputs" });
  assert.deepEqual(whenRefs(bare.when).map((r) => r.head), []);
  assert.deepEqual(evalWhen(bare.when, readOut(new Map(), new Set(), new Set())), { kind: "value", value: false });
  assert.deepEqual(evalWhen(bare.when, readOut(new Map([[asNode("a"), 1 as JsonValue]]), new Set(), new Set())), { kind: "value", value: true });

  const dotted = parseWhen("out.");
  assert.ok(dotted.ok);
  assert.deepEqual(dotted.when, { kind: "ref", node: asNode(""), path: [] });
  assert.deepEqual(whenRefs(dotted.when).map((r) => r.head), [asNode("")]);
});

test("a `when` nested past the parser's limit is refused, and one within it is read", () => {
  const parens = (n: number): string => `${"(".repeat(n)}out.a.ok == 1${")".repeat(n)}`;
  const nots = (n: number): string => `${"not ".repeat(n)}out.a.ok == 1`;
  for (const when of [parens(195), nots(976)]) assert.equal(parseWhen(when).ok, true);
  for (const when of [parens(196), nots(977), nots(30_000)]) {
    const parsed = parseWhen(when);
    assert.match(parsed.ok ? "" : parsed.msg, /^when: RecursionError: maximum recursion depth exceeded \(grammar: /u);
  }
});
