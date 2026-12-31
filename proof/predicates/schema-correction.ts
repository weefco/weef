import { expect, needs, status, attemptsOf, rowNote } from "../evidence.ts";
import { refusalsOf, proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  const [issues = []] = refusalsOf(e, "n");
  if (needs(unmet, issues.length > 0, "`n` opens with an answer its schema refuses", rowNote(e, "n"))) {
    const correction = attemptsOf(e, "n")[1]?.prompt ?? "";
    expect(fails, issues.every((issue) => correction.includes(issue.split(":")[0] ?? issue)),
      "the correction tells the child every key its answer was refused on", correction);
  }
  return { status: status(e, "n"), refused: [...issues] };
});
