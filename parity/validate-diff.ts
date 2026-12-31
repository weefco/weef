// Replay the committed mutation corpus (or stdin documents) through validate() and diff against the reference's recorded verdicts
// on accept/reject and (node, field) pair sets and counts.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { corpusEnv } from "./corpus-env.ts";
import type { ValidateEnv } from "../packages/core/src/grammar/env.ts";
import { REF_COMMIT } from "./reference.ts";
import { DoorFault, MAX_GRAPH_BYTES, type GraphWarning, type ValidateResult } from "../packages/core/src/grammar/errors.ts";
import { validate } from "../packages/core/src/grammar/validate.ts";
import { pairCounts, pairDiff, type DoubledRow, type PairRow } from "../packages/core/test/support/pair-contract.ts";

type VerdictLike = {
  ok?: boolean;
  errors?: { node: unknown; field: string; msg: string }[];
  warnings?: { node: unknown; field: string; msg: string }[];
} | null;

/** The oracle also allows bare warning strings; only the addressed rows are comparable. */
function warningRows(warnings: readonly (string | GraphWarning)[]): readonly { node: unknown; field: string; msg: string }[] {
  return warnings.filter((w): w is GraphWarning => typeof w !== "string");
}

/** Which half of the reference's output the pair set is read from. */
type Compare = "errors" | "warnings" | "refused";

export type DiffRecord = {
  readonly id: string;
  readonly agree: boolean;
  readonly acceptMismatch: boolean;
  readonly okRef: boolean;
  readonly okMine: boolean;
  readonly refOnly: readonly PairRow[];
  readonly mineOnly: readonly PairRow[];
  /** Pairs whose row count differs from the reference's. */
  readonly doubled: readonly DoubledRow[];
};

/** The reference side of one diff: the pair channel and the wire bytes. */
type Reference = {
  /** `errors` compares rejection rows, `warnings` an acceptance's advisory rows, `refused` a document the door never read. */
  readonly compare: Compare;
  /** The bytes the door measured, for the ceiling that precedes any verdict. */
  readonly bytes?: number;
};

/** One graph, one verdict, one diff; `verdict` is the reference's parsed `--json` stdout. */
export function diffOne(
  id: string,
  verdict: VerdictLike,
  graphJson: unknown,
  env: ValidateEnv,
  reference: Reference = { compare: "errors" },
): DiffRecord {
  const { compare } = reference;
  const refList =
    compare === "refused" || verdict === null || !Array.isArray(verdict[compare])
      ? []
      : verdict[compare] ?? [];
  const okRef = compare === "refused" ? false : verdict !== null && verdict.ok === true;
  // A `DoorFault` writes no verdict, like an oversized or unparseable document, so it reads as a refusal.
  let result: ValidateResult | null = null;
  try {
    result = validate(graphJson, env);
  } catch (error) {
    if (!(error instanceof DoorFault)) throw error;
  }
  const okMine = result !== null && result.ok;
  const mineList =
    result === null
      ? []
      : result.ok
        ? compare === "warnings"
          ? warningRows(result.warnings)
          : []
        : compare === "refused"
          ? []
          : result.errors;
  // For a warning probe the accept side must agree too, or a refusal naming the same pairs would pass.
  const bytes = reference.bytes ?? Buffer.byteLength(JSON.stringify(graphJson) ?? "", "utf8");
  const acceptMismatch =
    compare === "refused" ? okMine && bytes <= MAX_GRAPH_BYTES : okRef !== okMine;
  const { refOnly, mineOnly, doubled } = pairDiff(mineList, refList);
  const agree = !acceptMismatch && refOnly.length === 0 && mineOnly.length === 0 && doubled.length === 0;
  return { id, agree, acceptMismatch, okRef, okMine, refOnly, mineOnly, doubled };
}

function readJsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Counts and hashes only: what was replayed, and how much of it agreed. */
type Summary = {
  readonly reference_commit: string;
  readonly verdicts_sha256: string;
  readonly graphs: number;
  readonly agree: number;
  readonly mismatches: number;
};

function summarize(records: readonly DiffRecord[], verdictsPath: string): Summary {
  return {
    reference_commit: REF_COMMIT,
    verdicts_sha256: sha256(verdictsPath),
    graphs: records.length,
    agree: records.filter((r) => r.agree).length,
    mismatches: records.filter((r) => !r.agree).length,
  };
}

type MutationRow = {
  readonly id: string;
  readonly expected: string;
  readonly exit_code: number;
  readonly envelope: VerdictLike;
};

/** The committed mutation corpus: one file and one recorded verdict per mutation. */
export function runMutations(dir: string): { summary: Summary; records: DiffRecord[] } {
  const verdictsPath = join(dir, "verdicts.jsonl");
  const rows = readJsonl(verdictsPath) as unknown as MutationRow[];
  // The recorded fixtures scrub the env dir to `<PINNED-ENV>`; an absent directory of the same shape reproduces the pins.
  const env = corpusEnv({
    argvStableRoots: [join(dir, "env", "stable_root")],
  });
  const records = rows.map((row) => {
    const text = readFileSync(join(dir, `${row.id}.json`), "utf8");
    // A raw-bytes record (the malformed-JSON mutation) has no document; the text is what the door refuses.
    const graphJson = parseRecorded(text);
    const compare: Compare = row.expected === "warn" ? "warnings" : row.expected === "exit2" ? "refused" : "errors";
    return diffOne(row.id, row.envelope, graphJson, env, { compare, bytes: Buffer.byteLength(text, "utf8") });
  });
  return { records, summary: summarize(records, verdictsPath) };
}

/** Python's json writes bare Infinity/NaN: `1e9999` is Infinity in JS and NaN needs a sentinel. */
const NAN_SENTINEL = "\u0000NaN";

function parseRecorded(text: string): unknown {
  try {
    return JSON.parse(
      text
        .replace(/-Infinity\b/g, "-1e9999")
        .replace(/\bInfinity\b/g, "1e9999")
        .replace(/\bNaN\b/g, JSON.stringify(NAN_SENTINEL)),
      (_key, value) => (value === NAN_SENTINEL ? Number.NaN : value),
    ) as unknown;
  } catch {
    return text;
  }
}

function report(records: readonly DiffRecord[]): void {
  const bad = records.filter((r) => !r.agree);
  const byField = new Map<string, { id: string; dir: "ref-only" | "mine-only"; row: PairRow }[]>();
  for (const r of bad) {
    for (const row of r.refOnly) byField.set(row.field, [...(byField.get(row.field) ?? []), { id: r.id, dir: "ref-only", row }]);
    for (const row of r.mineOnly) byField.set(row.field, [...(byField.get(row.field) ?? []), { id: r.id, dir: "mine-only", row }]);
    if (r.acceptMismatch) console.log(`accept/reject ${r.id} ref=${r.okRef} ours=${r.okMine}`);
  }
  for (const [field, hits] of [...byField].sort(([, a], [, b]) => b.length - a.length)) {
    const graphs = new Set(hits.map((h) => h.id)).size;
    console.log(`\nfield ${field} (${hits.length} row${hits.length === 1 ? "" : "s"} in ${graphs} graph${graphs === 1 ? "" : "s"})`);
    for (const h of hits.slice(0, 4)) {
      console.log(`  ${h.id.slice(0, 24)} ${h.dir}  ref/our msg: ${h.row.msg.replace(/\s+/gu, " ").slice(0, 160)}`);
    }
    if (hits.length > 4) console.log(`  … ${hits.length - 4} more`);
  }
  const doubles = bad.flatMap((r) => r.doubled.map((row) => ({ id: r.id, row })));
  if (doubles.length > 0) {
    const byPair = new Map<string, { ids: string[]; row: DoubledRow }>();
    for (const { id, row } of doubles) {
      const prior = byPair.get(row.pair);
      byPair.set(row.pair, prior === undefined ? { ids: [id], row } : { ids: [...prior.ids, id], row });
    }
    console.log(`\ndoubled rows (${doubles.length} in ${new Set(doubles.map((d) => d.id)).size} graphs): a pair we emit more times than the reference`);
    for (const [, { ids, row }] of [...byPair].sort(([, a], [, b]) => b.ids.length - a.ids.length).slice(0, 20)) {
      console.log(`  (${row.node === "" ? "graph" : row.node}, ${row.field}) ours=${row.mine} ref=${row.ref} in ${ids.length} graph${ids.length === 1 ? "" : "s"}`);
      console.log(`    e.g. ${ids[0]?.slice(0, 24)}: ${row.msg.replace(/\s+/gu, " ").slice(0, 140)}`);
    }
    if (byPair.size > 20) console.log(`  … ${byPair.size - 20} more doubled pairs`);
  }
}

/** One document in, one verdict line out: the shape parity/gen/fuzz_diff.py compares pair sets on. */
function stdinPairs(envDir: string | undefined): void {
  const env = corpusEnv(envDir === undefined
    ? {}
    : { argvStableRoots: [join(envDir, "stable_root")] });
  const text = readFileSync(0, "utf8");
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const doc = parseRecorded(line);
    // The no-verdict split: a non-object or over-ceiling document is refused; a non-JSON line parsed to raw text is refused too.
    let refused =
      typeof doc !== "object" || doc === null || Array.isArray(doc) ||
      Buffer.byteLength(line, "utf8") > MAX_GRAPH_BYTES;
    let result: ValidateResult | null;
    try {
      result = refused ? null : validate(doc, env);
    } catch (error) {
      if (!(error instanceof DoorFault)) throw error;
      result = null;
      refused = true;
    }
    const pairList = (rows: readonly { node: unknown; field: string; msg: string }[]): [string, string][] =>
      [...pairCounts(rows).values()].map((r) => [r.node, r.field] as [string, string]);
    console.log(JSON.stringify({
      ok: result?.ok ?? false,
      refused,
      pairs: result === null || result.ok ? [] : pairList(result.errors),
      warns: result === null || !result.ok ? [] : pairList(warningRows(result.warnings)),
    }));
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const mutationsFlag = args.indexOf("--mutations");
  if (args.includes("--stdin-pairs")) {
    const envFlag = args.indexOf("--env-dir");
    stdinPairs(envFlag < 0 ? undefined : resolve(args[envFlag + 1] as string));
    return;
  }
  if (mutationsFlag < 0) {
    console.error("usage: validate-diff.ts --mutations <dir> | --stdin-pairs [--env-dir DIR]");
    process.exitCode = 2;
    return;
  }
  const result = runMutations(resolve((args[mutationsFlag + 1] ?? "parity/mutations") as string));
  report(result.records);
  const { summary } = result;
  console.log(`\nsummary: ${summary.graphs} graphs, ${summary.agree} agree, ${summary.mismatches} mismatches`);
  for (const r of result.records.filter((rec) => !rec.agree).slice(0, 60)) {
    const rows = [
      ...r.refOnly.map((row) => ({ dir: "ref-only" as const, row })),
      ...r.mineOnly.map((row) => ({ dir: "mine-only" as const, row })),
      ...r.doubled.map((row) => ({ dir: `count ours=${row.mine} ref=${row.ref}` as const, row })),
    ];
    console.log(`MISMATCH ${r.id}${r.acceptMismatch ? ` accept ref=${r.okRef} ours=${r.okMine}` : ""}`);
    for (const { dir, row } of rows) {
      console.log(`  ${dir} (${row.node === "" ? "graph" : row.node}, ${row.field}): ${row.msg.replace(/\s+/gu, " ").slice(0, 160)}`);
    }
  }
  if (summary.mismatches > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) main();
