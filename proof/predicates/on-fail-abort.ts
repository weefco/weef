import { expect, traceNode, status, field, errorClass, runnerExit, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails) => {
  // `abort` catches nothing: the failed record keeps its own class, is never skipped, and the run closes naming the flagger.
  expect(fails, status(e, "die") === "failed" && errorClass(e, "die") === "precondition",
    "the flagged death STANDS failed with its own class: an abort is never a tolerated skip", rowNote(e, "die"));
  const missing = field(e, "die", "missing");
  expect(fails, Array.isArray(missing) && missing.includes("seed.absent"), "the death keeps its own missing row", missing ?? null);
  expect(fails, status(e, "never") === "pending" && !spawned(e, "never") && !("output" in (traceNode(e, "never") ?? {})),
    "the dependent never spawns, and a pending node publishes no output", traceNode(e, "never") ?? null);
  expect(fails, runnerExit(e) === "aborted by die", "the closer is the abort's own sentence, naming the flagging node", runnerExit(e));
  return { exit: runnerExit(e) };
});
