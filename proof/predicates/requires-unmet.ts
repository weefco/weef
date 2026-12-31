import { expect, needs, status, outputOf, field, errorClass, runnerExit, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  const present = outputOf(e, "a") ?? {};
  if (needs(unmet, status(e, "a") === "done" && !("absent" in present), "`a` commits without the key `absent`", rowNote(e, "a"))) {
    for (const id of ["b", "g"]) {
      expect(fails, status(e, id) === "failed" && errorClass(e, id) === "precondition", `${id}: an unmet requires is a typed precondition`,
        rowNote(e, id));
      const missing = field(e, id, "missing");
      expect(fails, Array.isArray(missing) && missing.includes("a.absent"), `${id}: the record names the path that was not there`, missing ?? null);
      expect(fails, !spawned(e, id), `${id}: an unmet requires spawns nothing at all`);
    }
    expect(fails, spawned(e, "c"), "the satisfied requires must run", status(e, "c"));
    needs(unmet, spawned(e, "tail"), "`c` finishes, so the lane past it runs", rowNote(e, "c"));
  }
  return { exit: runnerExit(e) };
});
