import { expect, needs, status, errorClass, errorText, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  needs(unmet, status(e, "writer") === "done", "`writer` writes the file it declared", rowNote(e, "writer"));
  if (needs(unmet, errorClass(e, "ghost") === "effect_receipt", "`ghost` answers without writing the file it declared", rowNote(e, "ghost"))) {
    expect(fails, status(e, "ghost") === "failed" && errorText(e, "ghost").includes("missing"),
      "the demoted author is failed, and the error says the file is missing", rowNote(e, "ghost"));
  }
  return { writer: rowNote(e, "writer"), ghost: rowNote(e, "ghost") };
});
