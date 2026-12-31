import { expect, needs, status, outputOf, field, errorClass, errorText, rowNote, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, status(e, "good") === "done" && status(e, "boom") === "failed", "`good` commits and `boom` spends its one turn on a tool call",
    `${rowNote(e, "good")}, ${rowNote(e, "boom")}`)) {
    expect(fails, status(e, "jt") === "failed" && errorClass(e, "jt") === "precondition" && errorText(e, "jt").includes("join parent failed: boom"),
      "a terminal join fails when one parent failed, as a typed precondition that names it", rowNote(e, "jt"));
    expect(fails, status(e, "ja") === "done" && sameJson(outputOf(e, "ja"), { good: field(e, "good", "good") ?? null }),
      "the any-join drops the failed leg and carries only what settled done", outputOf(e, "ja") ?? null);
  }
  return { ja: outputOf(e, "ja") ?? null };
});
