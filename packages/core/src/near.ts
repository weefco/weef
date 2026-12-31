import { compareCodePoints } from "./json.ts";

/** The candidates at cutoff 0.6, the closest first, ranked `(ratio, candidate)` largest wins, the CANDIDATE
 *  first in the asymmetric ratio (`items` vs `lists` scores 0.4 this way, 0.6 the other). A tie
 *  puts the larger candidate name first, so the same key always gets one answer. */
export function near(name: string, candidates: readonly string[]): readonly string[] {
  return candidates
    .map((candidate): [number, string] => [matchRatio(candidate, name), candidate])
    .filter(([ratio]) => ratio >= 0.6)
    .sort((a, b) => (b[0] - a[0]) || compareCodePoints(b[1], a[1]))
    .map(([, candidate]) => candidate);
}

export const closest = (name: string, candidates: readonly string[]): string | undefined => near(name, candidates)[0];

/** The similarity ratio: 2 * matched / total over the recursive longest-match walk. */
function matchRatio(a: string, b: string): number {
  if (a.length + b.length === 0) return 1;
  let matched = 0;
  const stack: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (stack.length > 0) {
    const window = stack.pop() as [number, number, number, number];
    const hit = longestCommonRun(a, b, window[0], window[1], window[2], window[3]);
    if (hit === undefined) continue;
    const [i, j, size] = hit;
    matched += size;
    if (window[0] < i && window[2] < j) stack.push([window[0], i, window[2], j]);
    if (i + size < window[1] && j + size < window[3]) stack.push([i + size, window[1], j + size, window[3]]);
  }
  return (2 * matched) / (a.length + b.length);
}

/** The longest common substring inside a window, earliest in `a` then earliest in `b` on a tie. */
function longestCommonRun(
  a: string, b: string, alo: number, ahi: number, blo: number, bhi: number,
): [number, number, number] | undefined {
  let best: [number, number, number] | undefined;
  const runs = new Map<number, number>();
  for (let i = alo; i < ahi; i += 1) {
    const next = new Map<number, number>();
    for (let j = blo; j < bhi; j += 1) {
      if (a[i] !== b[j]) { next.set(j, 0); continue; }
      const size = (runs.get(j - 1) ?? 0) + 1;
      next.set(j, size);
      const start: [number, number, number] = [i - size + 1, j - size + 1, size];
      if (best === undefined || size > best[2]
        || (size === best[2] && (start[0] < best[0] || (start[0] === best[0] && start[1] < best[1]))))
        best = start;
    }
    runs.clear();
    for (const [j, size] of next) runs.set(j, size);
  }
  return best;
}
