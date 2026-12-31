// The closed error-class vocabulary: `tsc` fails on a misspelled class, a bad status, or reading a
// wire record without `parseErrorClass`, and the runtime test pins the whole list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_CLASSES, parseErrorClass } from "../src/engine/state.ts";
import type { ErrorClass, NodeRecord } from "../src/engine/state.ts";

// Each `@ts-expect-error` is an assertion: `tsc` fails the file if the line stops erroring.
// @ts-expect-error a misspelled class is a compile error now, not a status no law reads
const typo: ErrorClass = "anwsers";
// @ts-expect-error and so is a status the record cannot hold
const notAStatus: NodeRecord["status"] = "doneish";
// @ts-expect-error the wire's own spelling is not the internal field name
const wrongCasing: NodeRecord = { status: "done", error_class: "schema" };
void [typo, notAStatus, wrongCasing];

test("the vocabulary is exactly the classes the engine can produce or must read", () => {
  // A new class needs its laws on the read side decided before it joins the list.
  assert.deepEqual([...ERROR_CLASSES].sort(), [
    "answer", "answer_schema_invalid", "bead_close", "budget_exhausted", "cancelled", "cap_exhausted",
    "ceiling_exceeded", "crashed", "declared_failure",
    "effect_receipt", "fanout_empty", "incomplete_work", "inputs", "killed", "left_live_descendants", "malformed_turn",
    "not_logged_in", "precondition", "provider_400", "quorum", "quota_exhausted", "ratelimit", "resume_policy",
    "schema", "seat_wait", "spawn", "timeout", "transport", "transport_exhausted", "unknown",
    "unresolved_model",
  ]);
});

test("a word from disk enters the vocabulary by parsing, not by a cast", () => {
  assert.equal(parseErrorClass("schema"), "schema");
  assert.equal(parseErrorClass("budget_exhausted"), "budget_exhausted");
  // A word the engine never mints parses to nothing, not to a plausible member.
  assert.equal(parseErrorClass("anwsers"), undefined);
  assert.equal(parseErrorClass(undefined), undefined);
  assert.equal(parseErrorClass(7), undefined);
});
