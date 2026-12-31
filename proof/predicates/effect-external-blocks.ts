import { needs, field, runnerExit, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, _fails, unmet) => {
  // An external row is a finalize barrier: both authors are done, and the run still closes failed naming the one whose receipt is owed.
  needs(unmet, runnerExit(e) === "blocked by effect receipt act", "`act` answers without a receipt and `act2` with an equal one",
    `${rowNote(e, "act")}, ${rowNote(e, "act2")}, ${runnerExit(e)}`);
  return { exit: runnerExit(e), supplied: field(e, "act2", "effect_receipts") ?? null };
});
