import { expect, needs, errorClass, errorText, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, errorClass(e, "turns") === "cap_exhausted", "`turns` spends its one turn on a tool call", rowNote(e, "turns"))) {
    expect(fails, errorText(e, "turns").includes("turn cap"), "the error names the cap", errorText(e, "turns"));
  }
  if (needs(unmet, errorClass(e, "clock") === "timeout", "`clock` is still in its sleep when its wall falls", rowNote(e, "clock"))) {
    expect(fails, errorText(e, "clock").includes("timeout after"), "the error names the wall it hit", errorText(e, "clock"));
  }
  return { turns: errorText(e, "turns"), clock: errorText(e, "clock") };
});
