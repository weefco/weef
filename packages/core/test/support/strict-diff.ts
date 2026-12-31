// The strict law: a key one side lacks is `missing`/`extra`, never compared as `null`, so an absent field stays tellable from an
// explicit null. This file imports nothing from `src/`, so the conformance lane reaches the diff without the engine.
const isObject = (value: unknown): value is { [key: string]: unknown } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Every leaf that differs, as a path plus both sides; `ignore` names keys no comparison checks, and `path` and `problems` are the
 * recursion's carries. */
export function strictDiff(
  actual: unknown,
  want: unknown,
  path = "",
  problems: string[] = [],
  ignore: ReadonlySet<string> = new Set<string>(),
): string[] {
  if (Array.isArray(actual) || Array.isArray(want)) {
    if (!Array.isArray(actual) || !Array.isArray(want)) {
      problems.push(`${path}: got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}`);
    } else {
      if (actual.length !== want.length) problems.push(`${path}: length ${String(actual.length)}, want ${String(want.length)}`);
      for (let i = 0; i < Math.min(actual.length, want.length); i += 1) {
        strictDiff(actual[i], want[i], `${path}[${String(i)}]`, problems, ignore);
      }
    }
    return problems;
  }
  if (isObject(actual) && isObject(want)) {
    for (const key of [...new Set([...Object.keys(actual), ...Object.keys(want)])].sort()) {
      if (ignore.has(key)) continue;
      if (!Object.hasOwn(actual, key)) { problems.push(`${path}.${key}: missing, want ${JSON.stringify(want[key])}`); continue; }
      if (!Object.hasOwn(want, key)) { problems.push(`${path}.${key}: extra, got ${JSON.stringify(actual[key])}`); continue; }
      strictDiff(actual[key], want[key], `${path}.${key}`, problems, ignore);
    }
    return problems;
  }
  if (JSON.stringify(actual) !== JSON.stringify(want)) {
    problems.push(`${path || "<root>"}: got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}`);
  }
  return problems;
}
