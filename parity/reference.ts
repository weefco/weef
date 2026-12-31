// Reads the pinned reference commit out of parity/gen/recipe.py so the pin has one literal.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Read the pin at import; a pin that cannot be read is reported here rather than downstream. */
function pinnedCommit(): string {
  const at = resolve(here, "gen", "recipe.py");
  const matched = /^REF = "([0-9a-f]{40})"$/mu.exec(readFileSync(at, "utf8"));
  const commit = matched?.[1];
  if (commit === undefined) {
    throw new Error(`${at} holds no \`REF = "<40 hex>"\`: the pinned reference commit cannot be read`);
  }
  return commit;
}

export const REF_COMMIT: string = pinnedCommit();

/** The export directory from `WEEF_REF`, or "" when unset (callers skip the leg that needs it). */
export function referenceExport(): string {
  return process.env["WEEF_REF"]?.trim() ?? "";
}
