import { expect, needs, status, field, errorClass, errorText, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  // The gate is checked before anything is spawned, so the ungated publisher dies TYPED pre-execution.
  expect(fails, status(e, "pub-ungated") === "failed" && errorClass(e, "pub-ungated") === "precondition" && !spawned(e, "pub-ungated"),
    "a publisher with no proof upstream is refused typed, not run and not skipped", rowNote(e, "pub-ungated"));
  // `publisher_ungated` is the rule's identity an author can grep for; the sentence around it is free.
  const note = errorText(e, "pub-ungated");
  expect(fails, note.includes("publisher_ungated"), "the refusal names the rule that refused", note);
  const missing = field(e, "pub-ungated", "missing");
  expect(fails, Array.isArray(missing) && missing.length === 1 && String(missing[0]).includes("publisher_ungated"),
    "the record's missing list carries the refusal row", missing ?? null);
  if (needs(unmet, status(e, "proved") === "done", "`proved` commits done, which is what mints the token", rowNote(e, "proved"))) {
    expect(fails, spawned(e, "pub-ok"), "the publisher downstream of the proof runs: the gate opened on the minted token", rowNote(e, "pub-ok"));
  }
  return { refusal: note };
});
