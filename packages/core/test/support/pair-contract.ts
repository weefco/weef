// The validator pair contract: a `(node, field)` pair is the contract, msg text is free, and a pair's COUNT is part of it, so a
// doubled or collapsed law is a mismatch either way. `parity/gen/fuzz_diff.py`'s `node_key` re-encodes the same keying in Python;
// nothing here can notice a disagreement.

/** One error or warning row: addressed by node and field, with free prose a bare warning leaves out. */
type Row = { readonly node: unknown; readonly field: string; readonly msg?: string };

export type PairRow = {
  /** The pair key: the node's half, a NUL, the field's half. */
  readonly pair: string;
  /** The node's half, so a report can name the row. `""` for a graph-level row. */
  readonly node: string;
  readonly field: string;
  /** Kept for the report alone: the contract never reads it. */
  readonly msg: string;
};

export type DoubledRow = PairRow & {
  readonly mine: number;
  readonly ref: number;
};

type CountedRow = PairRow & { readonly count: number };

/** The node's half of a pair key: `""` for graph-level, the id for a string, else the JSON text of any junk `id`. */
function pairNode(node: unknown): string {
  return node === null || node === undefined ? "" : typeof node === "string" ? node : JSON.stringify(node) ?? "";
}

/** The pair key: the node's half, a NUL, the field's half, so no id or field can borrow another row's key. */
function pairOf(node: unknown, field: string): string {
  return `${pairNode(node)}\u0000${field}`;
}

export function pairCounts(rows: readonly Row[]): Map<string, CountedRow> {
  const out = new Map<string, CountedRow>();
  for (const row of rows) {
    const pair = pairOf(row.node, row.field);
    const prior = out.get(pair);
    if (prior === undefined) {
      out.set(pair, { pair, node: pairNode(row.node), field: row.field, msg: row.msg ?? "", count: 1 });
    } else {
      out.set(pair, { ...prior, count: prior.count + 1 });
    }
  }
  return out;
}

/** The rows only the reference emitted, the rows only we emitted, and the pairs whose count differs; three empty lists is agreement. */
export function pairDiff(
  mineRows: readonly Row[],
  refRows: readonly Row[],
): { readonly refOnly: PairRow[]; readonly mineOnly: PairRow[]; readonly doubled: DoubledRow[] } {
  const mine = pairCounts(mineRows);
  const ref = pairCounts(refRows);
  const refOnly: PairRow[] = [];
  const mineOnly: PairRow[] = [];
  const doubled: DoubledRow[] = [];
  for (const [, row] of ref) {
    if (!mine.has(row.pair)) refOnly.push(row);
  }
  for (const [pair, row] of mine) {
    if (!ref.has(pair)) mineOnly.push(row);
    const wanted = ref.get(pair)?.count ?? 0;
    if (row.count !== wanted) {
      doubled.push({ pair, node: row.node, field: row.field, msg: row.msg, mine: row.count, ref: wanted });
    }
  }
  return { refOnly, mineOnly, doubled };
}
