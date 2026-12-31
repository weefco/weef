import { expect, verdict } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails) => {
  const note = String(e.refusal ?? "");
  expect(fails, verdict(e) === "refused", "a graph with a rework edge must be refused at launch, not run", { verdict: verdict(e), note });
  expect(fails, note.includes("engine_loop_not_wired") || note.includes("rework"), "the refusal must say why it refused", note);
  expect(fails, Object.keys(e.nodes).length === 0 && Object.keys(e.children).length === 0, "a refused run spawns nothing", Object.keys(e.nodes));
  return { note };
});
