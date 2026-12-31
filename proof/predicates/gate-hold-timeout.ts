import { type JsonObject, expect, status, outputOf, field, runnerExit, attemptsOf, inputsOf } from "../evidence.ts";
import { heldMs, proof } from "../laws.ts";

export const suite = proof((e, fails) => {
  expect(fails, status(e, "def") === "done" && field(e, "def", "answer") === "no", "`def` auto-releases into its default option",
    outputOf(e, "def") ?? null);
  expect(fails, field(e, "def", "_machine") === "auto_release", "the record must say auto_release", field(e, "def", "_machine") ?? null);
  expect(fails, (inputsOf(e, "reader")["def"] as JsonObject | undefined)?.["answer"] === "no",
    "the auto-released answer reaches the next real prompt", inputsOf(e, "reader"));
  // An expired hold with no default_option keeps holding, so the run is parked, not answered.
  expect(fails, heldMs(e, "reader") >= 3000, "the hold must have expired before the run is judged", heldMs(e, "reader"));
  expect(fails, status(e, "bare") === "pending" && runnerExit(e) === "held at bare",
    "an expired hold with no default_option keeps holding: neither answered nor failed", { bare: status(e, "bare"), exit: runnerExit(e) });
  const waited = (attemptsOf(e, "reader")[0]?.atMs ?? 0) - (Date.parse(e.judgedAt) - e.wallMs);
  expect(fails, waited >= 3000, "`def` waited for its timer before it released", waited);
  return { waited_ms: waited };
}, {
  redriveAfterMs: 3500,
});
