// An adapter maps its harness's conversation, exit code and metering onto these fields and nothing else.
import type { JsonValue as GraphJsonValue } from "../grammar/types.ts";
import type { ChildDeath, ChildOutcome, HarvestSource, Served } from "./state.ts";

/** One round part no engine law is about is `other`. */
type TurnPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "toolCall" }
  | { readonly kind: "other" };

/** A `tool` round's `parts` are the command's own output and nothing else. */
export type Turn = {
  readonly role: "user" | "assistant" | "tool";
  readonly parts: readonly TurnPart[];
  /** The round completed rather than ending in an error, whatever its text claims. */
  readonly answered: boolean;
  /** What this one reply was billed for its input, never a running total: cache reads are left out
   *  and cache writes are in; 0 on every other role. */
  readonly inputTokens: number;
  /** What this one reply used in all; absent is no more than `inputTokens`. */
  readonly tokens?: number | undefined;
  /** The route this round was served on; absent is a round no provider answered. */
  readonly provider?: string;
  readonly modelId?: string;
};

/** What a program child said to one prompt; nothing printed yields no turns, so its death may be asked again for free. */
export function spoke(text: string): readonly Turn[] {
  return text === "" ? [] : [{ role: "assistant", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }];
}

/** `turns` holds the whole conversation, oldest first, this prompt and every earlier one of its key. The `timeout` of its agent counts
 *  from `sentAtMs`, or from the wake that asked for the prompt when that is left out. */
export type Round = { readonly sentAtMs?: number | undefined } & (
  | { readonly state: "running"; readonly turns: readonly Turn[] }
  | ({ readonly state: "ended" } & RoundEnd));

/** No `death` is a round the harness calls complete. */
export type RoundEnd = { readonly turns: readonly Turn[]; readonly endedAtMs: number; readonly death?: ChildDeath | undefined };

/** The rounds of the current attempt: everything after the last admitted input. */
const attemptTurns = (turns: readonly Turn[]): readonly Turn[] =>
  turns.slice(turns.findLastIndex((turn) => turn.role === "user") + 1);

const turnText = (turn: Turn): string[] =>
  turn.parts.flatMap((part) => (part.kind === TEXT_PART ? [part.text] : []));

export const TEXT_PART = "text" as const;

/** What the child said in the current attempt, oldest first. */
export const saidIn = (turns: readonly Turn[]): string =>
  attemptTurns(turns).flatMap((turn) => turn.role === "assistant" ? turnText(turn) : []).join("\n");

/** The provider and model id the LAST assistant round carried, never the one the caller asked for;
 *  no assistant round names no route. */
function servedRoute(turns: readonly Turn[]): Served {
  const answered = [...turns].reverse().find((turn) => turn.role === "assistant");
  const provider = answered?.provider;
  const modelId = answered?.modelId;
  return provider === undefined || modelId === undefined ? {} : { served_model: modelId, served_provider: provider };
}

/** API calls these rounds served: a round that ended in an error never answered. */
function apiCalls(turns: readonly Turn[]): number {
  return turns.filter((turn) => turn.role === "assistant" && turn.answered).length;
}

/** Whether a request of the current attempt reached a provider: an answered round is the proof. */
export function reachedProvider(turns: readonly Turn[]): boolean {
  return apiCalls(attemptTurns(turns)) > 0;
}

/** Whether this attempt made a tool call: the evidence that a dead one did work rather than only spoke. */
export function toolProgress(turns: readonly Turn[]): boolean {
  return attemptTurns(turns).some((turn) => turn.role === "assistant" && turn.parts.some((part) => part.kind === "toolCall"));
}

/** Whether the current attempt blew a limit its node declared, on API calls served or the input
 *  tokens the seat reported; an attempt starts from none. */
export function ceilingBlown(
  turns: readonly Turn[],
  limits: { readonly maxApiCalls?: number | undefined; readonly maxInputTokens?: number | undefined },
): ChildDeath | undefined {
  const attempt = attemptTurns(turns);
  const calls = apiCalls(attempt);
  if (limits.maxApiCalls !== undefined && calls > limits.maxApiCalls) {
    return { kind: "ceiling", ceiling: "max_api_calls", declared: limits.maxApiCalls, observed: calls };
  }
  const tokens = attempt.reduce((total, turn) => total + (turn.role === "assistant" ? turn.inputTokens : 0), 0);
  if (limits.maxInputTokens !== undefined && tokens > limits.maxInputTokens) {
    return { kind: "ceiling", ceiling: "max_input_tokens", declared: limits.maxInputTokens, observed: tokens };
  }
  return undefined;
}

export type Harvested = {
  readonly answer?: GraphJsonValue;
  readonly harvestSource?: HarvestSource;
  /** The merged capture this law read: the declared `## Remaining` tail is parsed out of exactly these. */
  readonly capture: string;
  /** The raw bytes of the ADOPTED `answer.json`, whose own declared tail rides the harvest. */
  readonly answerFile?: string;
  /** A clean round's `extractJson` refusal, kept so the no-parse correction can quote it. */
  readonly refusal?: string;
  readonly declinedFenceIssues?: readonly string[];
};

/** The outcome with its meter and route over the whole conversation; a life that metered nothing carries no `spend` field. */
export function metered(outcome: ChildOutcome, turns: readonly Turn[]): ChildOutcome {
  const spent = turns.reduce((total, turn) => total + (turn.role === "assistant" ? turn.tokens ?? turn.inputTokens : 0), 0);
  return { ...outcome, ...servedRoute(turns), ...(spent === 0 ? {} : { spend: spent }) };
}
