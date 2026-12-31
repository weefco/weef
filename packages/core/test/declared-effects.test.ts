// What a declared effect owes before its step may commit: the row measured for a declared file, and
// the receipt an answer brings for a change outside the run dir.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { declaredEffectGate, measureFiles } from "../src/engine/declared-effects.ts";
import type { JsonObject, JsonValue, Node } from "../src/grammar/types.ts";
import { simulate, typedGraph, type TapeEntry } from "./support/simulate.ts";

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

const NOTHING = { exists: false, bytes: 0, sha256: null, ok: false };
const READS: readonly { readonly name: string; readonly file?: string; readonly read: (path: string) => Buffer | undefined; readonly row: JsonObject; readonly refused?: string }[] = [
  { name: "a file that landed", read: () => Buffer.from("landed"), row: { exists: true, bytes: 6, sha256: digest("landed"), ok: true } },
  { name: "an empty file is there and proves nothing", read: () => Buffer.alloc(0), row: { exists: true, bytes: 0, sha256: digest(""), ok: false }, refused: "empty" },
  { name: "a file the disk refuses to read is a missing file", read: () => { throw new Error("ELOOP"); }, row: NOTHING, refused: "missing under the run dir" },
  // The door refuses such a path too. Here its bytes are there, and are not read.
  { name: "a path that walks out of its work dir", file: "work/../escape.txt", read: (path) => resolve("/run", path) === "/run/escape.txt" ? Buffer.from("x") : undefined,
    row: NOTHING, refused: "missing under the run dir" },
];
for (const { name, file = "work/p/out.txt", read, row, refused } of READS) {
  test(`a declared file: ${name}`, () => {
    const node = { id: "p", type: "agent", goal: "g", effects: [{ file }] } as unknown as Node;
    const stamp = { efp: "0", fpRuleVersion: 2 };
    const answered = { status: "done", output: { n: 1 }, ...stamp } as const;
    const receipts = { effectReceipts: [{ file, ...row }] };
    assert.deepEqual(declaredEffectGate(node, answered, measureFiles(node, read)), refused === undefined ? { ...answered, ...receipts }
      : { status: "failed", errorClass: "effect_receipt", error: `effect_receipt_unproven: ${file}: ${refused}`, output: answered.output, ...stamp, ...receipts });
  });
}

function run(nodes: JsonObject[], agents: Readonly<Record<string, TapeEntry>>) {
  const { trace } = simulate({ name: "effects", ...typedGraph({ name: "effects", nodes }), script: { agents }, trace: {} });
  return { end: [trace["verdict"], trace["runner_exit"]], rows: trace["nodes"] as Record<string, JsonObject> };
}
const agent = (id: string, extra: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: "g", ...extra });

const owes = (target: string, readback: string): JsonObject => ({ target, "expected-readback": readback });
const receipt = (target: string, expected: string, actual: JsonValue, verdict: JsonValue = true): JsonObject =>
  ({ target, "expected-readback": expected, "actual-readback": actual, verdict });
const brings = (...effect_receipts: JsonValue[]): TapeEntry => ({ answer: { ok: true, effect_receipts } });

test("an outside change is proved by one receipt of its own, and a null among the receipts is stepped over", () => {
  const { end } = run([agent("one", { effects: [owes("bead:1", "closed")] }), agent("two", { effects: [owes("bead:1", "closed"), owes("pr:7", "open")] })],
    { one: brings(null, receipt("bead:1", "closed", "closed")), two: brings(receipt("bead:1", "closed", "closed"), receipt("pr:7", "open", "open")) });
  assert.deepEqual(end, ["done", "done"]);
});

test("a receipt that says `true` proves nothing unless it read back what the step declares, and stands alone", () => {
  const { end } = run([agent("blank", { effects: [owes("bead:1", "closed")] }), agent("wrong", { effects: [owes("pr:7", "open")] }), agent("twice", { effects: [owes("pr:7", "open")] }), agent("paid", { effects: [owes("run:x", "done")] })],
    { blank: brings(receipt("bead:1", "closed", "")), wrong: brings(receipt("pr:7", "open", "merged")), twice: brings(receipt("pr:7", "open", "open"), receipt("pr:7", "open", "open")), paid: brings(receipt("run:x", "done", "done")) });
  assert.deepEqual(end, ["failed", "blocked by effect receipt blank,wrong,twice"]);
});

test("a fan-out's outside change is proved by an item that finished, and one that failed says nothing of it", () => {
  const schema = { type: "object", required: ["ok"] };
  const { end, rows } = run([agent("fan", { effects: [owes("pr:9", "open")], fanout: { goal: "publish {item}", items: ["a", "b", "c"], quorum: 2, schema } })], {
    "fan#0": brings(receipt("pr:9", "open", "open")),
    "fan#1": { answer: { effect_receipts: [receipt("pr:9", "open", "nothing yet", false)] } },
    "fan#2": brings(),
  });
  assert.deepEqual([((rows["fan"]?.["output"] ?? {}) as JsonObject)["failed_items"], end], [1, ["done", "done"]]);
});

const FILE = "out/p.md";
const COMMITS: readonly (readonly [string, JsonObject, JsonObject | undefined])[] = [
  ["a fan-out", { fanout: { goal: "do {item}", items: ["a"] } }, undefined],
  ["a step that `on_skip: pass` lets by", { when: "out.judge.ok == false", on_skip: "pass" }, { agent: "skipped" }],
];
for (const [name, extra, output] of COMMITS) {
  test(`${name} owes its declared file like any other step`, () => {
    const nodes = [agent("judge"), agent("p", { after: ["judge"], effects: [{ file: FILE }], ...extra })];
    const leaving = (files: Readonly<Record<string, string>>) => run(nodes, { judge: { answer: { ok: true }, files }, "*": { answer: { ok: true } } });
    const [unproven, proven] = [leaving({}), leaving({ [FILE]: "shipped" })];
    const row = unproven.rows["p"];
    assert.deepEqual([row?.["status"], row?.["error_class"], row?.["error"], unproven.end],
      ["failed", "effect_receipt", `effect_receipt_unproven: ${FILE}: missing under the run dir`, ["failed", "blocked by failed p"]]);
    if (output !== undefined) assert.deepEqual(row?.["output"], output);
    assert.deepEqual([proven.rows["p"]?.["status"], proven.end], ["done", ["done", "done"]]);
    assert.equal(((proven.rows["p"]?.["effect_receipts"] ?? []) as JsonObject[])[0]?.["sha256"], digest("shipped\n"));
  });
}
