import { expect, needs, status, fileJson, rowNote, storedOutput, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  // The two answers differ on purpose: a row that matched both could not say which one was read.
  const file = fileJson(e, "w", "answer.json");
  needs(unmet, status(e, "w") === "done" && file !== undefined && !sameJson(file, storedOutput(e, "w")),
    "`w` answers in its reply and leaves a different answer in answer.json", { row: rowNote(e, "w"), file: file ?? null });
  expect(fails, status(e, "w") !== "partial" || file !== undefined, "only a death reads answer.json", rowNote(e, "w"));
  return { answer_file: file ?? null };
});
