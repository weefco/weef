import { expect, needs, status, field, record, errorClass, errorText, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  if (needs(unmet, status(e, "p") === "partial", "`p` leaves its answer in answer.json and is still asleep when its wall falls", rowNote(e, "p"))) {
    expect(fails, errorClass(e, "p") !== "" && errorText(e, "p").includes("harvested from"),
      "the partial row keeps the death's class and says where its answer was read", rowNote(e, "p"));
    expect(fails, Array.isArray(record(e, "p")?.["remaining"]), "a partial record always carries its remaining tail",
      record(e, "p")?.["remaining"] ?? null);
    expect(fails, status(e, "plain") === "failed" && errorClass(e, "plain") === "precondition"
        && errorText(e, "plain").includes("blocked_by_partial_ancestor: p"),
      "a plain after-edge over a partial is blocked by a typed precondition that names it", rowNote(e, "plain"));
    const missing = field(e, "plain", "missing");
    expect(fails, Array.isArray(missing) && missing.includes("p"), "the record names the producer", missing ?? null);
    expect(fails, !spawned(e, "plain"), "a blocked node spawns nothing at all");
    expect(fails, status(e, "deep") === "pending", "the cascade stops at the blocked node, it does not skew it", status(e, "deep"));
    expect(fails, spawned(e, "opted"), "`after_partial` releases exactly this edge", status(e, "opted"));
  }
  if (needs(unmet, status(e, "pr") === "partial", "`pr` leaves its review in answer.json and is still asleep when its wall falls", rowNote(e, "pr"))) {
    const tail = record(e, "pr")?.["remaining"];
    expect(fails, Array.isArray(tail), "a partial record always carries its remaining tail", tail ?? null);
    expect(fails, spawned(e, "pr_child") === (Array.isArray(tail) && tail.length === 0),
      "a review whose remaining tail is empty releases its plain edges, and no other does", { tail: tail ?? null, child: status(e, "pr_child") });
  }
  return { p: rowNote(e, "p"), plain: rowNote(e, "plain") };
});
