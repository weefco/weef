import { needs, status, fileOf, outputOf, rowNote } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, _fails, unmet) => {
  const held = fileOf(e, "w", "note.txt");
  const said = outputOf(e, "w");
  if (needs(unmet, held !== undefined && typeof said?.["sha256"] === "string" && said["file"] === "note.txt",
    "`w` writes note.txt and answers its digest", rowNote(e, "w"))) {
    needs(unmet, said?.["sha256"] === held?.sha256, "the digest `w` answers is the digest of the bytes in its directory",
      { answered: said?.["sha256"] ?? null, disk: held?.sha256 ?? null });
  }
  needs(unmet, status(e, "w") === "done", "`w` commits with its declared file proven", rowNote(e, "w"));
  return { digest: held?.sha256 ?? null };
});
