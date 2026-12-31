// What the start of a run says of a file that a fan-out's ledger declares; the door asks nothing of the disk.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { bootLedgerErrors } from "../src/grammar/rules-ledger.ts";
import { validate } from "../src/grammar/validate.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";

const BYTES = Buffer.from("the artifact");
const digest = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
const DIGEST = digest("the artifact");
const OTHER = digest("something else").toUpperCase();

const CASES: readonly { readonly file: string; readonly sha256?: string; readonly gone?: true; readonly says?: RegExp }[] = [
  { file: "art/x.txt" }, { file: "art/x.txt", sha256: DIGEST }, { file: "art/x.txt", sha256: DIGEST.toUpperCase() },
  { file: "art/x.txt", sha256: `${DIGEST.slice(0, 32)}${DIGEST.slice(32).toUpperCase()}` },
  { file: "art/x.txt", sha256: OTHER, says: new RegExp(`artifact 'art/x\\.txt' sha256 mismatch: on disk ${DIGEST}, declared ${OTHER}`, "u") },
  { file: "art/x.txt", gone: true, says: /is missing source artifact 'art\/x\.txt'/u },
  // A climb that lands inside is a path like any other, and a backslash is a character of a name.
  { file: "a/../b/x.txt" }, { file: "work/../x.txt" }, { file: "work\\n1\\x.txt" },
  ...["..", "work/..", "work/../..", "../../../../etc/passwd"].map((file) => ({ file, says: /escapes the run dir/u })),
];
for (const { file, sha256, gone, says } of CASES) {
  test(`a ledger file: ${file}${sha256 === undefined ? "" : ` of ${sha256.slice(0, 4)}…${sha256.slice(-4)}`}${gone ? " that is gone" : ""}`, () => {
    const graph = { name: "ledger", nodes: [{ id: "src", type: "agent", goal: "g" },
      { id: "fan", type: "agent", after: ["src"], fanout: { goal: "g", items: ["x"], ledger: [{ source: "src.ok", artifact: { file, ...(sha256 === undefined ? {} : { sha256 }) } }] } }] };
    assert.equal(validate(graph, corpusEnv()).ok, true, "the door leaves it to the start");
    const rows = bootLedgerErrors(graph, () => (gone ? undefined : BYTES));
    assert.deepEqual(rows.map(({ node, field }) => [node, field]), says === undefined ? [] : [["fan", "fanout.ledger"]]);
    if (says !== undefined) assert.match(rows[0]?.msg ?? "", says);
  });
}
