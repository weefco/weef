import { strictDiff } from "./strict-diff.ts";
import type { JsonValue } from "../../src/grammar/types.ts";

/** The keys no comparison checks: the event log is info-only in the schema and is P5's surface. */
export const IGNORED_KEYS: readonly string[] = ["events_order"];

/** Every leaf that differs, as a path plus both sides, with this lane's default `ignore` of the event log. */
export function diffTrace(
  actual: JsonValue,
  want: JsonValue,
  opts: { readonly ignore?: ReadonlySet<string> } = {},
): string[] {
  return strictDiff(actual, want, "", [], opts.ignore ?? new Set(IGNORED_KEYS));
}
