// The refusal prose is a parity byte, so these sentences hold one spelling.
import type { BeadClose, DeclaredEffect, JsonObject, Node, NodeId } from "../grammar/types.ts";
import { runDirRelative } from "../grammar/laws.ts";
import { sha256Hex } from "../grammar/wire.ts";
import { isJsonObject } from "../json.ts";
import type { MeasuredFile } from "./adapter.ts";
import { servedItemAnswers } from "./resolve.ts";
import { receiptsIn, served, type DeclaredEffectFact, type ErrorClass, type NodeRecord, type ReadStatus } from "./state.ts";

/** Why a step that says it is done has not kept its promise, by what the harness finds now, or nothing: a `repo`
 *  promises that no change in it is left uncommitted, and a `bead_close` that it is closed. */
export type Unkept = (promise: { readonly repo: string } | { readonly bead: BeadClose }) => string | undefined;

/** How a step's word is held against the world: `measure` finds the files it declares as the run dir holds them, in
 *  declaration order. */
export type Proof = { readonly measure: (node: Node) => readonly MeasuredFile[]; readonly unkept: Unkept };

/** Bytes of one declared path, or undefined when nothing is there. A throwing reader reads missing. */
type ReadFile = (relativePath: string) => Buffer | undefined;

/** The rows a node declares, in declaration order. Only an agent or an echo can declare any. */
function declaredEffects(node: Node): readonly DeclaredEffect[] {
  return node.type === "agent" || node.type === "echo" ? node.effects ?? [] : [];
}
const localRow = (row: DeclaredEffect): row is Extract<DeclaredEffect, { file: string }> => "file" in row;
const externalRow = (row: DeclaredEffect): row is Extract<DeclaredEffect, { target: string }> => "target" in row;

/** Is each declared external effect's readback proven by the receipts the committed output carries? */
function externalReceipts(node: Node, record: NodeRecord | undefined): readonly boolean[] {
  const declared = declaredEffects(node).filter(externalRow);
  if (declared.length === 0) return [];
  const answer = record?.output;
  const sources = node.type === "agent" && node.fanout !== undefined && record !== undefined
    && isJsonObject(answer)
    ? servedItemAnswers(record.output) ?? []
    : [answer];
  const supplied = sources.flatMap((source) => receiptsIn(source));
  return declared.map((row) => {
    const matches = supplied.filter((candidate) => candidate !== null && typeof candidate === "object"
      && !Array.isArray(candidate) && candidate["target"] === row.target);
    const receipt: JsonObject = matches.length === 1 ? matches[0] as JsonObject : {};
    const actual = receipt["actual-readback"];
    return receipt["verdict"] === true
      && receipt["expected-readback"] === row["expected-readback"]
      && typeof actual === "string" && actual.trim() !== "" && actual === row["expected-readback"];
  });
}

/** The measured rows and refusal sentences, each in declaration order. */
type DeclaredEffectMeasurement = {
  readonly facts: readonly DeclaredEffectFact[];
  readonly failures: readonly string[];
};

/** Measure every declared local row against what the caller's reader reaches: a path outside the run
 *  dir and a reader that throws both read as missing. */
export function measureFiles(node: Node, read: ReadFile): readonly MeasuredFile[] {
  const facts: MeasuredFile[] = [];
  for (const row of declaredEffects(node)) {
    if (!localRow(row)) continue; // external evidence is a finalize barrier, never an author retry
    const file = row.file;
    let data: Buffer | undefined;
    if (runDirRelative(file)) {
      try {
        data = read(file);
      } catch {
        data = undefined;
      }
    }
    facts.push({ file, exists: data !== undefined, bytes: data?.byteLength ?? 0,
      sha256: data === undefined ? null : sha256Hex(data) });
  }
  return facts;
}

/** Must this record carry a census? A declared external row's evidence is a readback, not a census. */
function censusOwed(node: Node, record: NodeRecord): boolean {
  return declaredEffects(node).some(localRow) && served(record.status);
}

function measureDeclaredEffects(node: Node, facts: readonly MeasuredFile[]): DeclaredEffectMeasurement {
  const rows = declaredEffects(node).filter(localRow);
  const measured: DeclaredEffectFact[] = [];
  const failures: string[] = [];
  facts.forEach((fact, at) => {
    const row = rows[at];
    if (row === undefined) return;
    const failure = rowFailure(row, fact);
    if (failure !== null) failures.push(failure);
    measured.push({ ...fact, ok: failure === null });
  });
  return { facts: measured, failures };
}

function rowFailure(row: DeclaredEffect, fact: Omit<DeclaredEffectFact, "ok">): string | null {
  const f = fact.file;
  if (!fact.exists) return `${f}: missing under the run dir`;
  if (fact.bytes === 0) return `${f}: empty`;
  if ("min_bytes" in row && row.min_bytes !== undefined && fact.bytes < row.min_bytes) {
    return `${f}: ${String(fact.bytes)}B < min_bytes ${String(row.min_bytes)}`;
  }
  if ("sha256" in row && row.sha256 !== undefined && fact.sha256 !== row.sha256) {
    return `${f}: sha256 mismatch (got ${fact.sha256 ?? ""})`;
  }
  return null;
}

/** The record as it may land: the world is looked at only for a record that owes something. */
export function receipted(node: Node, record: NodeRecord, { measure, unkept }: Proof): NodeRecord {
  return promiseGate(node, censusOwed(node, record) ? declaredEffectGate(node, record, measure(node)) : record, unkept);
}

/** An agent that may not close the item its `bead_close` names says `close-pending: <why>`, and so claims nothing. */
const CLAIMS_NOTHING = "close-pending:";

function promiseGate(node: Node, record: NodeRecord, unkept: Unkept): NodeRecord {
  if (!served(record.status)) return record;
  const left = node.type === "agent" && node.repo !== undefined ? unkept({ repo: node.repo }) : undefined;
  if (left !== undefined) return demoted(record, "incomplete_work", left);
  const bead = node.type === "agent" || node.type === "echo" ? node.bead_close : undefined;
  if (bead === undefined || JSON.stringify(record.output ?? null).includes(CLAIMS_NOTHING)) return record;
  const open = unkept({ bead });
  return open === undefined ? record : demoted(record, "bead_close", `bead_close_unproven: ${bead.id}: ${open}`);
}

/** The record with the census rows it owes, or the demote that names the rows it could not prove; `facts` are in
 *  declaration order. */
export function declaredEffectGate(node: Node, record: NodeRecord, facts: readonly MeasuredFile[]): NodeRecord {
  const { facts: rows, failures } = measureDeclaredEffects(node, facts);
  const receipt = rows.length === 0 ? {} : { effectReceipts: rows };
  if (failures.length === 0) return { ...record, ...receipt };
  return { ...demoted(record, "effect_receipt", `effect_receipt_unproven: ${failures.join("; ")}`), ...receipt };
}

/** The record of a step that is not taken at its word: it still says what the work left and what it cost. */
function demoted(record: NodeRecord, errorClass: ErrorClass, error: string): NodeRecord {
  return {
    status: "failed", error, errorClass,
    efp: record.efp, fpRuleVersion: record.fpRuleVersion,
    ...(record.output === undefined ? {} : { output: record.output }),
    ...(record.spend === undefined ? {} : { attempts: record.attempts ?? 0, spend: record.spend }),
  };
}

/** The finalize barrier: every settled node that declares external effects and holds no verified
 *  readback holds the run's close. */
export function unreceiptedNodes(
  nodes: readonly Node[],
  states: ReadonlyMap<NodeId, ReadStatus>,
  records: ReadonlyMap<NodeId, NodeRecord>,
): NodeId[] {
  const unreceipted: NodeId[] = [];
  for (const node of nodes) {
    if (states.get(node.id) === "skipped") continue;
    if (externalReceipts(node, records.get(node.id)).some((proven) => !proven)) unreceipted.push(node.id);
  }
  return unreceipted;
}
