import { type JsonObject, expect, needs, status, outputOf, field, inputsOf, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  const want = e.gateAnswers["gate"] ?? null;
  if (needs(unmet, status(e, "seed") === "done", "`seed` commits, so the run reaches its gate", rowNote(e, "seed"))) {
    expect(fails, status(e, "gate") === "done" && field(e, "gate", "answer") === want,
      "the gate commits the value that was delivered", outputOf(e, "gate") ?? e.refusal ?? null);
    expect(fails, !("_machine" in (outputOf(e, "gate") ?? {})), "a human release carries no _machine marker", outputOf(e, "gate") ?? null);
    expect(fails, field(e, "gate", "answer") === want && (inputsOf(e, "reader")["gate"] as JsonObject | undefined)?.["answer"] === want,
      "the answer reaches the next real prompt", inputsOf(e, "reader"));
  }
  return { answer: want };
}, {
  answers: { gate: "yes" },
});
