// Everything the grammar is told of the machine, as plain data: the grammar opens no file and reads no environment.
import type { NonEmpty, ReasoningLevel } from "./types.ts";

/** An empty catalog is a legal value: a bare model name then fails to resolve, and only `p/m` literals or provider-paired names pass. */
export type ModelCatalog = {
  /** `defaultModel` in the model table `WEEF_MODEL_TABLE` names; null when the host sets none. */
  readonly defaultModel: string | null;
  /** alias -> provider/model. */
  readonly aliases: Readonly<Record<string, string>>;
  /** Tier name -> its target (a model id or another name); a node's `model` may name a tier. */
  readonly tiers: Readonly<Record<string, string>>;
  /** Host provider name -> the weef provider serving it; an empty map means no literal `p/m` splits. */
  readonly providers: Readonly<Record<string, string>>;
  /** The host-wide ban floor unioned into every graph policy. */
  readonly forbiddenModels: readonly string[];
};

/** The provider a host route is served on here: the mapped seat spelling, or the claimed name when the host maps nothing. */
export function seatProvider(models: ModelCatalog, claimed: string): string {
  return Object.hasOwn(models.providers, claimed) ? models.providers[claimed] as string : claimed;
}

export type ArgvStableRoot = string;

export type ResidencyFacts = {
  readonly residentFiles: readonly string[];
  readonly realpaths: Readonly<Record<string, string>>;
  readonly linkedWorktrees: readonly string[];
};

export type Residency = {
  readonly isResidentFile: (path: string) => boolean;
  /** A file this process may execute, which is what a search of PATH stops at. */
  readonly isProgram: (path: string) => boolean;
  readonly realpath: (path: string) => string;
  readonly isLinkedWorktree: (dir: string) => boolean;
};

export function recordedResidency(facts: ResidencyFacts): Residency {
  const files = new Set(facts.residentFiles);
  const worktrees = new Set(facts.linkedWorktrees);
  return {
    isResidentFile: (path) => files.has(path),
    isProgram: (path) => files.has(path),
    realpath: (path) => facts.realpaths[path] ?? path,
    isLinkedWorktree: (dir) => worktrees.has(dir),
  };
}

/** The most that a graph may ask for. What it gets when it asks for nothing is `laneWidths`' to say. */
export type OwnerCaps = {
  readonly maxConcurrency: number;
  readonly maxItemConcurrency: number;
};

export type ValidateEnv = {
  readonly models: ModelCatalog;
  readonly reasoningLevels: NonEmpty<ReasoningLevel>;
  readonly argvRoots: NonEmpty<ArgvStableRoot>;
  readonly caps: OwnerCaps;
  readonly pathDirs?: readonly string[];
  readonly residency: Residency;
  /** The harness keys the host serves, `profile` with the names a step may give; a graph naming any other is refused. */
  readonly serves?: {
    readonly bead_close?: true; readonly display_title?: true; readonly exec?: true; readonly mode?: true;
    readonly profile?: readonly string[]; readonly read_only?: true; readonly repo?: true;
  };
};

// `constructor` and `toString` are legal model names, so a bare subscript reads `Object.prototype` where the answer is absent.
export function aliasTarget(env: ValidateEnv, name: string): string | undefined {
  return Object.hasOwn(env.models.aliases, name) ? env.models.aliases[name] : undefined;
}
