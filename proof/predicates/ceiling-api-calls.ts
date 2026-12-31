import { expect, needs, status, errorText, attemptsOf, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  const calls = attemptsOf(e, "turns")[0]?.replies.length ?? 0;
  const note = errorText(e, "turns");
  if (needs(unmet, calls > 1, "`turns` needs a second call", rowNote(e, "turns"))) {
    expect(fails, note.includes("ceiling_exceeded: node declared max_api_calls=1"),
      "the error names the ceiling and the number the author declared", note);
    expect(fails, Number(/carried api_calls=(\d+)/.exec(note)?.[1]) === calls, "the error names the calls the child really made", { note, calls });
    expect(fails, attemptsOf(e, "turns").length === 1, "one attempt, zero re-drives: the ladder does not re-bill a ceiling",
      attemptsOf(e, "turns").length);
  }
  needs(unmet, status(e, "room") === "done", "`room` answers inside its ceiling", rowNote(e, "room"));
  // `just` needs nothing from its model; whether one call or two, `everyRun` holds it to what it made.
  const boundary = attemptsOf(e, "just")[0]?.replies.length ?? 0;
  return { error: note, calls, boundary };
});
