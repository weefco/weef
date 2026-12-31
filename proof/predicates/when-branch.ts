import { expect, needs, status, outputOf, field, skippedList, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, status(e, "judge") === "done", "`judge` commits the verdict the gates read", rowNote(e, "judge"))) {
    expect(fails, status(e, "go") === "done" && field(e, "go", "answer") === "yes" && field(e, "go", "_machine") === "auto_release",
      "the gate whose `when` holds opens, and its timer releases it on the default option", outputOf(e, "go") ?? null);
    const passed = outputOf(e, "hold") ?? {};
    expect(fails, status(e, "hold") === "done" && passed["gate"] === "skipped" && typeof passed["when"] === "string" && !("answer" in passed),
      "`on_skip: pass` records the expression the gate skipped on, and answers nothing", passed);
    for (const lane of ["ship_it", "hold_it"]) expect(fails, spawned(e, lane), `${lane}: the lane behind an open gate runs`, status(e, lane));
    expect(fails, status(e, "stop") === "skipped" && field(e, "stop_it", "skipped") === "all deps pruned" && !spawned(e, "stop_it"),
      "a gate whose `when` fails prunes the lane behind it, with the cascade sentinel", outputOf(e, "stop_it") ?? null);
    needs(unmet, spawned(e, "tail"), "both open lanes finish, so the node they converge on runs",
      `${rowNote(e, "ship_it")}, ${rowNote(e, "hold_it")}`);
  }
  return { skipped: [...skippedList(e)] };
});
