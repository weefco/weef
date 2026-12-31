import { expect, status, spawned, promptOf } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails) => {
  const goal = promptOf(e, "probe");
  expect(fails, goal.includes(`names the repo ${e.bindings["repo"] ?? ""}.`), "the pinned run key must render into the real prompt", goal.slice(0, 200));
  expect(fails, goal.includes("the word small in the size field"), "the by-case for the default tune value must be the goal that ran", goal.slice(0, 200));
  expect(fails, promptOf(e, "bare").includes('"required":["token"]'),
    "defaults.schema is the contract a node with no schema of its own is held to", promptOf(e, "bare").slice(-400));
  for (const id of ["ghost", "child"]) {
    expect(fails, status(e, id) !== "done" && !spawned(e, id), `${id}: a where-clause the tune default fails takes the node and its dependents out`,
      status(e, id));
  }
  return { ghost: status(e, "ghost"), child: status(e, "child") };
}, {
  bindings: { repo: "acme/repo" },
});
