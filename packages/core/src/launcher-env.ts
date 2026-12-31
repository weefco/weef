// The one file that touches `process.env` to build a `ValidateEnv`, so every layer below receives the host as data.
import { hostResidency } from "./residency-probe.ts";
import { nonEmpty } from "./grammar/parse.ts";
import type { NonEmpty, ReasoningLevel } from "./grammar/types.ts";
import { seatModelTable } from "./model-table.ts";
import type { ArgvStableRoot, ValidateEnv } from "./grammar/env.ts";

/** The reasoning ladder a host that reads no seat settings answers; `resolveThinking` lowers `ultra` to the ceiling. */
const FALLBACK_REASONING: NonEmpty<ReasoningLevel> = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

const SYSTEM_ARGV_ROOTS: NonEmpty<ArgvStableRoot> = ["/usr", "/bin", "/sbin", "/opt"];

function expandUser(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? home + path.slice(1) : path;
}

function hostArgvRoots(harnessRoots: readonly string[]): readonly string[] {
  const home = process.env["HOME"] ?? "~";
  const raw = process.env["WEEF_ARGV_STABLE_ROOTS"];
  if (raw !== undefined && raw !== "") {
    return raw
      .split(":")
      .filter((entry) => entry.trim() !== "")
      .map((entry) => expandUser(entry.trim(), home));
  }
  return [...harnessRoots, `${home}/.local/bin`];
}

/** The PATH a gate's check gets: without the relative entries, and undefined when none is left, since an empty PATH is that folder
 * again. */
export function checkPath(path: string | undefined): string | undefined {
  const absolute = (path ?? "").split(":").filter((dir) => dir.startsWith("/"));
  return absolute.length === 0 ? undefined : absolute.join(":");
}

/** This machine as a `ValidateEnv`; `harnessRoots` are the absolute folders a harness keeps its programs in unless
 * `WEEF_ARGV_STABLE_ROOTS` says which count. */
export function hostEnv(harnessRoots: readonly string[] = []): ValidateEnv {
  const argvRoots = nonEmpty([...SYSTEM_ARGV_ROOTS, ...hostArgvRoots(harnessRoots)]) ?? SYSTEM_ARGV_ROOTS;
  const pathDirs = (process.env["PATH"] ?? "").split(":").filter((dir) => dir !== "");
  return {
    models: seatModelTable(process.env),
    reasoningLevels: FALLBACK_REASONING,
    argvRoots,
    caps: { maxConcurrency: 4, maxItemConcurrency: 8 },
    pathDirs,
    residency: hostResidency,
  };
}
