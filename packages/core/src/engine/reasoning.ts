import type { ThinkingLevel } from "./adapter.ts";

/** The keys are the union and every value is a rung of it, so a rung the union gains reads as a missing
 *  key and a rung it renames as a type error. */
const ENGINE_RUNGS: Record<ThinkingLevel, ThinkingLevel> = {
  off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
};

/** The same table read by a name the author typed: any string in, a rung or nothing out. */
const RUNG_BY_NAME = new Map<string, ThinkingLevel>(Object.entries(ENGINE_RUNGS));

/** `ultra` is the rung one past the top of weef's own ladder: the ceiling of it is the one level weef
 *  serves in its place. */
const LOWERED_RUNGS: Readonly<Record<string, ThinkingLevel>> = { ultra: "max" };

export function resolveThinking(asked: string | undefined): ThinkingLevel | undefined {
  if (asked === undefined) return undefined;
  const name = asked.trim().toLowerCase();
  if (name === "") return undefined;
  return RUNG_BY_NAME.get(name === "none" ? "off" : name) ?? LOWERED_RUNGS[name];
}
