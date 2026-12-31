// A readable per-item diff: LCS line diff, capped so one moved envelope cannot flood the terminal.
const MAX_LINES = 60;

function lineDiff(wantText, gotText) {
  const a = wantText.split("\n");
  const b = gotText.split("\n");
  // Payloads above the cap fall back to a side-by-side dump instead of a quadratic LCS table.
  if (a.length * b.length > 250_000) {
    return [
      ...a.slice(0, 15).map((l) => `  want| ${l}`),
      "  …",
      ...b.slice(0, 15).map((l) => "  got | " + l),
    ];
  }
  const m = a.length;
  const n = b.length;
  const table = new Uint32Array((m + 1) * (n + 1));
  const at = (i, j) => table[i * (n + 1) + j];
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      table[i * (n + 1) + j] = a[i] === b[j]
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push(`   ${a[i]}`);
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      out.push(`-  ${a[i]}`);
      i += 1;
    } else {
      out.push(`+  ${b[j]}`);
      j += 1;
    }
  }
  while (i < m) { out.push(`-  ${a[i]}`); i += 1; }
  while (j < n) { out.push(`+  ${b[j]}`); j += 1; }
  return out;
}

/** One mismatched item as a heading plus its diff (or an add/remove note). */
export function formatItem(item) {
  if (item.kind === "added") return [`MISSING  ${item.id}`, "  (in the baseline, not captured now — it disappeared or its id changed)"];
  if (item.kind === "removed") return [`EXTRA  ${item.id}`, "  (captured now, not in the baseline — new behavior needs a re-record)"];
  const lines = [`MISMATCH  ${item.id}`];
  const diff = lineDiff(item.want, item.got);
  const shown = diff.filter((line) => line[0] === "-" || line[0] === "+" || line[0] === " " || line[0] === "\t");
  let printed = 0;
  for (const line of shown) {
    if (printed >= MAX_LINES) { lines.push(`  … ${String(shown.length - printed)} more lines`); break; }
    lines.push(`  ${line}`);
    printed += 1;
  }
  return lines;
}

export const DIFF_ITEM_CAP = 12;
