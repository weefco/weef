// The recipe's pinned host as a `ValidateEnv`: the seat env with the recipe's `PATH` and argv roots.
import { hostEnv } from "../packages/core/src/launcher-env.ts";
import { hostResidency } from "../packages/core/src/residency-probe.ts";
import { nonEmpty } from "../packages/core/src/grammar/parse.ts";
import type { NonEmpty } from "../packages/core/src/grammar/types.ts";
import { recordedResidency, type ArgvStableRoot, type ResidencyFacts, type ValidateEnv } from "../packages/core/src/grammar/env.ts";

/** The two dirs the recipe's `shutil.which` may search. */
const RECIPE_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin"];

/** The four prefixes `stable_argv_roots()` always adds. */
const RECIPE_SYSTEM_ROOTS: NonEmpty<ArgvStableRoot> = ["/usr", "/bin", "/sbin", "/opt"];

/** The recipe's host as a `ValidateEnv`; each override replaces one host fact the caller holds. */
export function corpusEnv(
  overrides: {
    readonly argvStableRoots?: readonly string[];
    readonly pathDirs?: readonly string[];
    readonly residency?: ResidencyFacts;
  } = {},
): ValidateEnv {
  const seat = hostEnv();
  // An override replaces the seat's list and keeps only the system prefixes (always non-empty; fallback is for the type).
  const argvRoots = overrides.argvStableRoots === undefined
    ? seat.argvRoots
    : nonEmpty([...RECIPE_SYSTEM_ROOTS, ...overrides.argvStableRoots]) ?? seat.argvRoots;
  const pathDirs = overrides.pathDirs ?? RECIPE_PATH_DIRS;
  const residency = overrides.residency === undefined
    ? hostResidency
    : recordedResidency(overrides.residency);
  return {
    ...seat,
    argvRoots,
    pathDirs,
    residency,
  };
}
