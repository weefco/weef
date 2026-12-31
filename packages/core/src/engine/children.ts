import { isJsonObject } from "../json.ts";
import type { JsonValue } from "../grammar/types.ts";
import { harvestStamp, noParseNote, schemaRefusalNote, toolCallAsText } from "./answer.ts";
import {
  ledgerOf, servedOf, type ChildDeath, type ChildOutcome, type ErrorClass, type HarvestSource, type Settled,
} from "./state.ts";

/** A death outranks an answer; an answer that is not a plain object commits `output: null`. */
export function settleChild(outcome: ChildOutcome): Settled {
  return { ...verdictOf(outcome), ...ledgerOf(outcome), ...servedOf(outcome) };
}

function verdictOf(outcome: ChildOutcome): Settled {
  const { answer, death, harvestSource = "stdout" } = outcome;
  const harvestCapture = death?.kind === "exit" ? death.capture : outcome.capture ?? "";
  if (death === undefined) {
    if (answer === undefined) {
      return { status: "failed", errorClass: "answer", error: NO_ANSWER_ERROR };
    }
    return { status: "done", ...answerOutput(answer) };
  }
  switch (death.kind) {
    case "wall":
      return answer === undefined
        ? { status: "failed", errorClass: "timeout", error: wallDeathError(death.declaredS) }
        : {
            status: "partial",
            ...answerOutput(answer),
            errorClass: "timeout",
            error: wallHarvestError(death.declaredS, harvestSource),
            ...harvestStamp(answer, harvestCapture, outcome.answerFile),
          };
    case "exit":
      return answer === undefined ? noAnswerFailure(death, outcome, exitError(death.code, death.capture))
        : {
            status: "partial",
            ...answerOutput(answer),
            errorClass: deathClass(death),
            error: harvestedExitError(death.code, harvestSource),
            // An EMPTY remaining tail makes a shape-only producer releasable; a declared bullet owes it.
            ...harvestStamp(answer, harvestCapture, outcome.answerFile),
          };
    case "turn-limit":
      return {
        status: answer === undefined ? "failed" : "partial",
        ...(answer === undefined ? {} : { ...answerOutput(answer), ...harvestStamp(answer, harvestCapture, outcome.answerFile) }),
        errorClass: "cap_exhausted",
        error: turnCapError(death.turns, answer === undefined ? undefined : harvestSource),
      };
    case "model-error":
      return answer === undefined ? noAnswerFailure(death, outcome, modelCallError(death.detail))
        : {
            status: "partial",
            ...answerOutput(answer),
            ...harvestStamp(answer, harvestCapture, outcome.answerFile),
            errorClass: deathClass(death),
            error: modelCallError(death.detail, harvestSource),
          };
    case "interrupted":
      return {
        status: answer === undefined ? "failed" : "partial",
        ...(answer === undefined ? {} : { ...answerOutput(answer), ...harvestStamp(answer, harvestCapture, outcome.answerFile) }),
        errorClass: "crashed",
        error: interruptedError(verdictLines(death.detail), answer === undefined ? undefined : harvestSource),
      };
    case "rejected":
      return {
        status: "failed",
        ...(answer === undefined ? {} : answerOutput(answer)),
        errorClass: "schema",
        error: schemaRefusalNote(death.issues),
      };
    case "unparseable":
      return {
        status: "failed",
        output: answer === undefined ? null : answer,
        errorClass: "schema",
        error: noParseNote(death.error),
      };
    case "ceiling":
      return {
        status: "failed",
        errorClass: "ceiling_exceeded",
        error: ceilingError(death.ceiling, death.declared, death.observed),
      };
    case "no-answer":
      return { status: "failed", errorClass: "answer", error: NO_ANSWER_ERROR };
    case "declared":
      return { status: "failed", ...(answer === undefined ? {} : answerOutput(answer)), errorClass: "declared_failure", error: DECLARED_ERROR };
    case "killed":
      return { status: "failed", errorClass: "killed", error: KILLED_ERROR };
    case "no-seat":
      return { status: "failed", errorClass: "seat_wait", error: `no seat was free for it within ${String(death.waitedS)}s, so it was not asked` };
    default: {
      const _exhaustive: never = death;
      return _exhaustive;
    }
  }
}

function noAnswerFailure(death: ChildDeath, outcome: ChildOutcome, error: string): Settled {
  const errorClass = outcome.retrySpent === true ? "transport_exhausted" : deathClass(death);
  if (death.kind === "exit" && errorClass === "unknown" &&
    outcome.declinedFenceIssues !== undefined && outcome.declinedFenceIssues.length > 0) {
    return {
      status: "failed",
      errorClass: "answer_schema_invalid",
      error: answerSchemaInvalidError(death.code, outcome.declinedFenceIssues, death.capture),
    };
  }
  return { status: "failed", errorClass, error };
}

/** The class a death commits on its own; the transient ladder asks before it commits one. */
export function deathClass(death: ChildDeath): ErrorClass {
  switch (death.kind) {
    case "model-error": return death.cause === "quota" ? "quota_exhausted" : death.cause === "login" ? "not_logged_in" : classifyError(providerText(death));
    case "exit": return classifyError(providerText(death));
    case "wall": return "timeout";
    case "turn-limit": return "cap_exhausted";
    case "rejected": return "schema";
    case "unparseable": return "schema";
    case "ceiling": return "ceiling_exceeded";
    case "no-answer": return "answer";
    case "interrupted": return "crashed";
    case "declared": return "declared_failure";
    case "killed": return "killed";
    case "no-seat": return "seat_wait";
    default: {
      const _exhaustive: never = death;
      return _exhaustive;
    }
  }
}

/** What a death holds of the provider's words, a known cause first in the spelling the markers read. */
function providerText(death: ChildDeath): string {
  if (death.kind === "exit") return death.capture;
  if (death.kind !== "model-error") return "";
  if (death.cause === undefined || death.cause === "quota" || death.cause === "login" || death.cause === "limit") return death.detail;
  return death.cause === "connection" ? `connection error. ${death.detail}` : `error code: ${String(death.cause)} - ${death.detail}`;
}

const TRANSPORT_EXACT = ["connection error.", "request timed out.",
  "openai.apiconnectionerror. connection error.", "openai.apitimouterror. request timed out.",
  "httpx.connecterror", "remoteprotocolerror", "connecttimeout", "readtimeout"];
const TRANSPORT_TOKENS = [...TRANSPORT_EXACT, "rate limit", "too many requests"];
const TRANSPORT_STATUS = [408, 409, 425, 429, 500, 502, 503, 504];
const PROVIDER400_TOKENS = ["badrequesterror", "not supported"];
// A marker, never a class: a false positive only picks WHICH capped sleep the transient ladder draws.
const RATE_LIMIT_TOKENS = ["rate limit", "too many requests"];
const QUOTA_PHRASE_TOKENS = ["usage limit", "quota exceeded", "quota exceeded for", "subscription",
  "out of credits", "spending limit", "insufficient_quota"];
const ACCOUNT_STATE_TOKENS = ["quota limit", "limit reached", "billing", "hard limit", "usage cap"];
/** A wait so short that the limit is one per minute, and passes. */
const SHORT_WAIT = /(?:try again|retry) (?:in|after) [\d.]+ ?(?:ms|s|secs?|seconds?)\b/u;
const QUOTA_HORIZON = /reset(?:s|ting)?\D{0,10}?(\d+)\s*(hour|hr|h|day|d|min|minute)/u;
const UNRESOLVED_MODEL_TOKENS = ["model not found", "no such model", "unknown model",
  "model does not exist", "unresolved model"];
const MODEL404_TOKENS = ["error code: 404", "http 404"];
const CAP_TOKENS = ["tool-call limit", "tool call limit", "turn limit"];
const STATUS_CODE = /(?:error code:|http)\s*(\d{3})/u;

function hasAny(low: string, tokens: readonly string[]): boolean {
  return tokens.some((token) => low.includes(token));
}

const markerLine = (line: string): boolean => {
  const low = line.toLowerCase();
  return low.includes("error code: ")
    || TRANSPORT_EXACT.some((exact) => low === exact || low.startsWith(exact));
};

/** The LAST machine-readable marker line decides; with no marker line the death is `unknown`, since
 *  inventing one would move a node into the retry ladder. */
function classifyError(text: string): ErrorClass {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const marker = [...lines].reverse().find(markerLine);
  const cls = classified(marker);
  // An unknown rc!=0 death whose reply is serialized tool-call markup is `malformed_turn`, so it enters the bounded ladder.
  return cls === "unknown" && toolCallAsText(text) ? "malformed_turn" : cls;
}

function classified(marker: string | undefined): ErrorClass {
  if (marker === undefined) return "unknown";
  const low = marker.toLowerCase();
  if (hasAny(low, UNRESOLVED_MODEL_TOKENS) || hasAny(low, MODEL404_TOKENS)) return "unresolved_model";
  if (hasAny(low, PROVIDER400_TOKENS) || low.includes("error code: 400") || low.includes("http 400")) return "provider_400";
  if (low.includes("429")) {
    // "limit reached" alone is an account that is used up, and "rate limit reached" is not.
    const passes = hasAny(low, RATE_LIMIT_TOKENS) || SHORT_WAIT.test(low);
    if (hasAny(low, QUOTA_PHRASE_TOKENS) || QUOTA_HORIZON.test(low) || (!passes && hasAny(low, ACCOUNT_STATE_TOKENS))) return "quota_exhausted";
  }
  if (hasAny(low, CAP_TOKENS)) return "cap_exhausted";
  if (hasAny(low, TRANSPORT_TOKENS)) return "transport";
  const status = STATUS_CODE.exec(low);
  if (status !== null && TRANSPORT_STATUS.includes(Number(status[1]))) return "transport";
  return "unknown";
}

/** The rate-limit subclass test over the whole death text; it picks the backoff, never whether a ladder re-drives. */
export function rateLimitedDeath(death: ChildDeath): boolean {
  const low = providerText(death).toLowerCase();
  if (hasAny(low, RATE_LIMIT_TOKENS)) return true;
  const status = STATUS_CODE.exec(low);
  return status !== null && status[1] === "429";
}

// Every death sentence is built here; the baselines hold these bytes.
const NO_ANSWER_ERROR = "no fenced json answer from the child";
const DECLARED_ERROR = "the agent says that its work did not land";
const KILLED_ERROR = "killed by its owner";
function wallPhrase(declaredS: number): string {
  return `declared ${String(declaredS)}s, died at effective ${String(declaredS)}s`;
}

function wallDeathError(declaredS: number): string {
  return `timeout after ${String(declaredS)}s (${wallPhrase(declaredS)})`;
}

/** The wall's line for a child whose printed answer was taken before the kill, named by where it came from. */
function wallHarvestError(declaredS: number, source: HarvestSource): string {
  return `timeout after ${String(declaredS)}s (${wallPhrase(declaredS)}; `
    + `answer harvested from ${source} before the kill)`;
}

function exitError(code: number, capture: string): string {
  return `child exited rc=${String(code)}: ${verdictLines(capture)}`;
}

function harvestedExitError(code: number, source: HarvestSource): string {
  return `child exited rc=${String(code)} (answer harvested from ${source})`;
}

/** An rc!=0 death that would land `unknown`, whose capture carries a fenced json answer that fails the node schema. */
function answerSchemaInvalidError(code: number, issues: readonly string[], capture: string): string {
  return `child exited rc=${String(code)}: answer_schema_invalid — the capture carries a fenced `
    + `json answer that parses but fails the node schema (${issues.join("; ")}); `
    + `verdict: ${verdictLines(capture)}`;
}

// In the three below `source` is where an answer was harvested from, and absent when there is none.
function turnCapError(turns: number, source?: HarvestSource): string {
  return `child died at the turn cap after ${String(turns)} turns`
    + (source === undefined ? "" : ` (answer harvested from ${source})`);
}

function modelCallError(detail: string, source?: HarvestSource): string {
  return source === undefined ? `model error: ${verdictLines(detail)}` : `model error: ${verdictLines(detail)} (answer harvested from ${source})`;
}

/** Cut off from outside — an abort, a crash loop, a restart limit, an orphaned task; `detail` arrives in its final form. */
export function interruptedError(detail: string, source?: HarvestSource): string {
  return source === undefined ? `child interrupted: ${detail}` : `child interrupted (answer harvested from ${source})`;
}

/** The ceiling kills the attempt, with no harvest. */
function ceilingError(
  ceiling: "max_api_calls" | "max_input_tokens",
  declared: number,
  observed: number,
): string {
  const observedKey = ceiling === "max_api_calls" ? "api_calls" : "input_tokens";
  return `ceiling_exceeded: node declared ${ceiling}=${String(declared)}; the attempt's own `
    + `accounting carried ${observedKey}=${String(observed)} at the sample instant (the round was ended `
    + "at the seam, no answer committed; never retried)";
}

const VERDICT_CHARS = 200;

function verdictLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" | ")
    .slice(0, VERDICT_CHARS);
}

/** A committed answer is a document; a scalar or list answer commits no output at all. */
function answerOutput(answer: JsonValue): { readonly output?: JsonValue } {
  return isJsonObject(answer) ? { output: answer } : {};
}

/** The classes the transient ladder may re-drive: a death about the run, with no api call made. */
export const TRANSIENT_CLASSES: ReadonlySet<ErrorClass> = new Set<ErrorClass>(["transport", "unknown"]);

/** The classes the bounded (tool-progress) ladder may re-drive; the dead attempt must also prove tool progress. */
export const BOUNDED_CLASSES: ReadonlySet<ErrorClass> = new Set<ErrorClass>([
  "timeout", "cap_exhausted", "transport", "malformed_turn",
]);