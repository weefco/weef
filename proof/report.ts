// A results file may name no developer's home: the run's scratch root becomes `$WORK`, the checkout a
// repo-relative path, and any other path is left as it is.

/** One absolute prefix, and the portable spelling that replaces it. */
type PathRoot = {
  readonly absolute: string;
  readonly spelling: string;
};

/** The run's own scratch root: `work_root` reads `$WORK/work`, `store` reads `$WORK/store.sqlite`. */
export const WORK = "$WORK";

/** Rewrite every string leaf's matching roots to portable spellings, longest root first and whole
 *  segments only; an empty spelling makes the tail relative. */
export function portable<T>(value: T, roots: readonly PathRoot[]): T {
  return rewrite(value as unknown, sorted(roots)) as T;
}

function sorted(roots: readonly PathRoot[]): readonly PathRoot[] {
  return [...roots].sort((a, b) => b.absolute.length - a.absolute.length);
}

function rewrite(value: unknown, roots: readonly PathRoot[]): unknown {
  if (typeof value === "string") {
    let current = value;
    for (const root of roots) current = rewriteOne(current, root);
    return current;
  }
  if (Array.isArray(value)) return value.map((item) => rewrite(item, roots));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = rewrite(item, roots);
    return out;
  }
  return value;
}

const PATH_CHAR = /[A-Za-z0-9._\-~]/u;

/** Every occurrence of `root.absolute` that ends at a path boundary becomes `root.spelling`. */
function rewriteOne(text: string, root: PathRoot): string {
  const { absolute, spelling } = root;
  if (absolute === "") return text;
  let result = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf(absolute, from);
    if (at < 0) return result + text.slice(from);
    const end = at + absolute.length;
    const next = text[end];
    result += text.slice(from, at);
    // Only a boundary ends a segment; anything that could continue a path belongs to a longer path this root does not own.
    if (next === undefined || !PATH_CHAR.test(next)) {
      result += spelling;
      from = spelling === "" && next === "/" ? end + 1 : end;
    } else {
      result += absolute;
      from = end;
    }
  }
}
