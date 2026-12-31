import { expect, needs, status, outputOf, field, errorClass, skippedList, spawned, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  // The class a death was caught with, or the one it kept because nothing caught it.
  const died = (id: string, how: string) => status(e, id) !== "partial" && (field(e, id, "caught_error_class") ?? errorClass(e, id)) === how;
  const isCaught = (id: string, words: string) => status(e, id) === "skipped" && field(e, id, "skipped") === "on_fail"
    && String(field(e, id, "caught_error") ?? "").includes(words);
  if (needs(unmet, died("cap", "cap_exhausted"), "`cap` spends its one turn on a tool call", rowNote(e, "cap"))) {
    expect(fails, isCaught("cap", "turn cap"), "a fallback catches the death as a skip that keeps its own class and words", outputOf(e, "cap") ?? null);
    expect(fails, spawned(e, "fb"), "the fallback runs", status(e, "fb"));
    needs(unmet, spawned(e, "next"), "`fb` finishes, so the run goes on through the fallback", rowNote(e, "fb"));
  }
  if (needs(unmet, died("wall", "timeout"), "`wall` is still in its sleep when its wall falls", rowNote(e, "wall"))) {
    expect(fails, isCaught("wall", "timeout after"), "`on_fail: skip` catches a wall death with the timeout class", outputOf(e, "wall") ?? null);
    expect(fails, status(e, "dep") === "skipped" && field(e, "dep", "skipped") === "all deps pruned" && !spawned(e, "dep"),
      "a skipped parent prunes its dependent with the cascade sentinel", outputOf(e, "dep") ?? null);
  }
  return { skipped: [...skippedList(e)] };
});
