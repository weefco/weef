import { expect, needs, status, runnerExit, rowNote } from "../evidence.ts";
import { heldMs, proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, status(e, "seed") === "done", "`seed` commits, so the gate is asked", rowNote(e, "seed"))) {
    expect(fails, heldMs(e, "seed") >= 1000, "the hold must have expired before the run is judged", heldMs(e, "seed"));
    expect(fails, !e.finished && status(e, "park") === "pending" && runnerExit(e) === "held at park",
      "an expired hold with no default_option keeps holding: neither answered nor failed", { park: rowNote(e, "park"), exit: runnerExit(e) });
  }
  return { gate: status(e, "park") };
}, {
  redriveAfterMs: 1500,
});
