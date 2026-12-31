import { expect, needs, status, rowNote, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  const name = "relpath.txt";
  // Every directory of the run, its root and the shared work root included, so a red names the escape.
  const landed = Object.entries(e.nodes).filter(([, node]) => node.files.some((f) => f.name === name))
    .map(([dir]) => (dir === "" ? "<run root>" : dir === ".." ? "<work root>" : dir));
  if (needs(unmet, landed.length > 0, "`w` writes by a relative path", rowNote(e, "w"))) {
    expect(fails, sameJson(landed, ["w"]), "a relative write lands in `w` alone", landed);
  }
  needs(unmet, status(e, "w") === "done", "`w` commits with its declared file proven", rowNote(e, "w"));
  return { landed };
});
