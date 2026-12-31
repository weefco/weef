import { expect, needs, status, spawned, inputsOf, rowNote, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, status(e, "seed") === "done" && status(e, "dead") === "failed", "`seed` commits and `dead` spends its one turn on a tool call",
    `${rowNote(e, "seed")}, ${rowNote(e, "dead")}`)) {
    expect(fails, spawned(e, "past"), "an order_only edge lets `past` run over its dead parent", status(e, "past"));
    // `dead` has no data to leak and `quiet` has, so it is `quiet` that puts this to the test.
    expect(fails, sameJson(Object.keys(inputsOf(e, "past")), ["seed"]), "no data is injected over an order_only edge", inputsOf(e, "past"));
    expect(fails, status(e, "data") === "pending" && !spawned(e, "data"),
      "a data edge on a failed parent leaves the child pending forever", status(e, "data"));
  }
  return { told: inputsOf(e, "past") };
});
